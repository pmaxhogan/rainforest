import { describe, expect, test } from "vitest";
import { RfError, getTool } from "@rainforest/core";
import {
  Admission,
  DEADLINE_RESERVE_MS,
  DEFAULT_COOLDOWN_MS,
  Pacer,
  type CallLimits,
  type PageContext,
} from "@rainforest/browser";
import { createBrowserController, type SessionProvider } from "../src/browser-controller.ts";
import {
  awaitBudget,
  readBack,
  requireBudget,
  runWithBudget,
  setSettleScaleForTests,
  settle,
  type FlowContext,
} from "../src/flows/common.ts";
import { createRouter, forCall } from "../src/flows/index.ts";
import { OFFER_TOKEN_TTL_MS } from "../src/flows/offer-token.ts";
import { nullLogger } from "../src/log.ts";
import { sampleConfig } from "./fakes.ts";
import { tmpPaths } from "./helpers.ts";

function clock(start = 1_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

interface Waiting {
  /** Moves the test clock, so a wait made by the call passes at once. */
  advance: (ms: number) => unknown;
  /** The limits of the tool call, as the router hands them to the session. */
  limits?: CallLimits;
}

/**
 * A session whose `run` gives one call at a time the browser, like the real one, and
 * whose page waits for the pacing budget the way the real session does (admission.ts).
 */
function fakeProvider(pacer: Pacer, now: () => number, waiting?: Waiting) {
  let queue: Promise<unknown> = Promise.resolve();
  let attached = 0;
  const slept: number[] = [];
  const admit = (): Admission =>
    new Admission({
      pacer,
      now,
      sleep: async (ms) => {
        slept.push(ms);
        waiting?.advance(ms);
      },
      ...(waiting?.limits ? { limits: waiting.limits } : {}),
    });
  let admission = admit();
  const page = {
    waitForPacing: (ms: number, why: string) => admission.wait(ms, why),
  } as unknown as PageContext;
  const session = {
    run<T>(work: (ctx: PageContext) => Promise<T>): Promise<T> {
      const next = queue
        .catch(() => {})
        .then(() => {
          admission = admit();
          return work(page);
        });
      queue = next;
      return next;
    },
  };
  const provider = {
    session: async () => {
      attached++;
      return session;
    },
    pacer: () => pacer,
    setSignedIn: () => {},
    showOnScreen: () => {},
  } as unknown as SessionProvider;
  return { provider, session, page, slept, attached: () => attached };
}

function context(pacer: Pacer, now: () => number, waiting?: Waiting) {
  const fake = fakeProvider(pacer, now, waiting);
  const ctx: FlowContext = { browser: fake.provider, now, signal: new AbortController().signal };
  return { ctx, ...fake };
}

function refusal(run: () => unknown): RfError {
  try {
    run();
  } catch (error) {
    if (error instanceof RfError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

/** A computer whose burst cap is six loads, so a short research session fills it. */
const SIX = { burst: { loads: 6 } } as const;

/** Six loads in 40 seconds: the shape of a short research session that fills that cap. */
function fullBurst() {
  const c = clock();
  const pacer = new Pacer({ ...SIX, now: c.now });
  const at = [0, 8, 19, 29, 34, 40];
  const types = ["search", "search", "product", "offers", "product", "product"] as const;
  let last = 0;
  at.forEach((s, i) => {
    c.advance((s - last) * 1000);
    last = s;
    pacer.record(types[i]!);
  });
  c.advance(14_000);
  return { c, pacer };
}

describe("requireBudget", () => {
  test("passes when the loads fit", () => {
    const c = clock();
    const { ctx } = context(new Pacer({ now: c.now }), c.now);
    expect(() => requireBudget(ctx, { cart: 2, product: 2 })).not.toThrow();
  });

  test("the refusal carries the real wait, not a fixed one", () => {
    const { c, pacer } = fullBurst();
    const { ctx } = context(pacer, c.now);
    const error = refusal(() => requireBudget(ctx, { cart: 2, product: 2 }));
    expect(error.payload).toEqual({
      code: "throttled",
      message:
        "this action needs 4 page loads and only 0 fit the pacing budget right now; all 4 fit in 575 s",
      retry_after_s: 575,
      details: { needed: 4, available: 0 },
    });
    // Waiting exactly that long is enough.
    c.advance(575_000);
    expect(() => requireBudget(ctx, { cart: 2, product: 2 })).not.toThrow();
  });

  test("a note that depends on the wait is appended", () => {
    const { c, pacer } = fullBurst();
    const { ctx } = context(pacer, c.now);
    const seen: number[] = [];
    const error = refusal(() =>
      requireBudget(ctx, { cart: 1 }, (waitMs) => {
        seen.push(waitMs);
        return "bring a fresh offer_id";
      }),
    );
    expect(seen).toEqual([546_000]);
    expect(error.payload.message).toBe(
      "this action needs 1 page loads and only 0 fit the pacing budget right now; all 1 fit in 546 s. bring a fresh offer_id",
    );
    expect(error.payload.retry_after_s).toBe(546);
  });

  test("a cool-down is named as one and lasts as long as the cool-down", () => {
    const c = clock();
    const pacer = new Pacer({ now: c.now });
    pacer.coolDown("captcha");
    c.advance(60_000);
    const { ctx } = context(pacer, c.now);
    const error = refusal(() => requireBudget(ctx, { list: 2 }));
    expect(error.payload).toEqual({
      code: "throttled",
      message: "this browser is cooling down after an account prompt",
      retry_after_s: (DEFAULT_COOLDOWN_MS - 60_000) / 1000,
      details: { needed: 2, available: 0, reason: "captcha" },
    });
  });

  test("a need larger than a cap can never fit and promises no retry time", () => {
    const c = clock();
    const { ctx } = context(new Pacer({ now: c.now, burst: { loads: 3 } }), c.now);
    const error = refusal(() => requireBudget(ctx, { cart: 2, product: 2 }));
    expect(error.payload.code).toBe("throttled");
    expect(error.payload.retry_after_s).toBeUndefined();
    expect(error.payload.details).toEqual({ needed: 4, available: 3 });
  });
});

describe("runWithBudget", () => {
  test("a call refused up front never touches the browser", async () => {
    const { c, pacer } = fullBurst();
    const { ctx, attached } = context(pacer, c.now);
    let ran = false;
    await expect(
      runWithBudget(ctx, { cart: 2 }, async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({ payload: { code: "throttled", retry_after_s: 554 } });
    expect(ran).toBe(false);
    expect(attached()).toBe(0);
  });

  test("budget spent by a call queued ahead is seen before the flow starts", async () => {
    const c = clock();
    const pacer = new Pacer({ ...SIX, now: c.now });
    pacer.record("search");
    pacer.record("search");
    const { ctx, session } = context(pacer, c.now);
    // A read holds the browser and loads one page while the write waits behind it.
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const read = session.run(async () => {
      await held;
      pacer.record("product");
    });
    // Four loads fit when the write is submitted (2 of 6 used) ...
    expect(pacer.waitFor({ cart: 2, product: 2 })).toBe(0);
    let ran = false;
    const write = runWithBudget(ctx, { cart: 2, product: 2 }, async () => {
      ran = true;
      return "added";
    });
    const outcome = write.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    release();
    await read;
    // ... but only three once it holds the browser, so it must not start.
    const settled = await outcome;
    expect(ran).toBe(false);
    expect(settled).toMatchObject({
      error: { payload: { code: "throttled", details: { needed: 4, available: 3 } } },
    });
  });

  test("a flow whose loads fit runs with the browser and returns its result", async () => {
    const c = clock();
    const { ctx, attached } = context(new Pacer({ now: c.now }), c.now);
    await expect(runWithBudget(ctx, { list: 2 }, async () => "done")).resolves.toBe("done");
    expect(attached()).toBe(1);
  });
});

describe("a short wait for the budget happens inside the call", () => {
  /** The full burst, 30 s before its two oldest loads leave the window. */
  function thirtySecondsShort() {
    const { c, pacer } = fullBurst();
    // Two loads fit once the second (at 8 s) is 10 minutes old: at 608 s. Now is 54 s.
    c.advance(524_000);
    expect(pacer.waitFor({ cart: 2 })).toBe(30_000);
    return { c, pacer };
  }

  test("a write that is half a minute short waits for its loads, then runs", async () => {
    const { c, pacer } = thirtySecondsShort();
    const { ctx, attached, slept } = context(pacer, c.now, { advance: c.advance });
    const started = c.now();
    let roomWhenRun = -1;
    await expect(
      runWithBudget(ctx, { cart: 2 }, async () => {
        roomWhenRun = pacer.headroom("cart");
        return "moved";
      }),
    ).resolves.toBe("moved");
    expect(attached()).toBe(1);
    // One wait of exactly the shortfall (plus the timer pad), made before the flow began.
    expect(slept).toEqual([30_050]);
    expect(c.now() - started).toBe(30_050);
    expect(roomWhenRun).toBe(2);
  });

  test("a call the session will not let wait is refused with the exact time, and does not run", async () => {
    const { c, pacer } = thirtySecondsShort();
    // This call spent most of its deadline queued behind others.
    const limits = { deadlineAt: c.now() + 30_000 + DEADLINE_RESERVE_MS - 1 };
    const { ctx, slept } = context(pacer, c.now, { advance: c.advance, limits });
    let ran = false;
    await expect(
      runWithBudget(ctx, { cart: 2 }, async () => {
        ran = true;
      }),
    ).rejects.toMatchObject({
      payload: {
        code: "throttled",
        retry_after_s: 30,
        details: { needed: 2, available: 0 },
      },
    });
    expect(ran).toBe(false);
    expect(slept).toEqual([]);
  });

  test("a cool-down is not waited out, even one that is nearly over", async () => {
    const c = clock();
    const pacer = new Pacer({ now: c.now });
    pacer.coolDown("soft_challenge", 20_000);
    const { ctx, attached, slept } = context(pacer, c.now, { advance: c.advance });
    await expect(runWithBudget(ctx, { cart: 2 }, async () => "x")).rejects.toMatchObject({
      payload: {
        code: "throttled",
        message: "this browser is cooling down after an account prompt",
        retry_after_s: 20,
      },
    });
    expect(attached()).toBe(0);
    expect(slept).toEqual([]);
  });

  test("a need that can never fit is refused without a wait", async () => {
    const c = clock();
    const pacer = new Pacer({ now: c.now, burst: { loads: 3 } });
    const { ctx, page, slept } = context(pacer, c.now, { advance: c.advance });
    await expect(awaitBudget(ctx, page, { cart: 2, product: 2 })).rejects.toMatchObject({
      payload: { code: "throttled", details: { needed: 4, available: 3 } },
    });
    expect(slept).toEqual([]);
  });

  test("awaitBudget returns at once when the loads fit", async () => {
    const c = clock();
    const { ctx, page, slept } = context(new Pacer({ now: c.now }), c.now, {
      advance: c.advance,
    });
    await expect(awaitBudget(ctx, page, { cart: 2, product: 2 })).resolves.toBeUndefined();
    expect(slept).toEqual([]);
  });
});

describe("each tool call's limits reach the session", () => {
  function recordingProvider() {
    const runs: { maxQueue: unknown; limits: unknown }[] = [];
    const calls: string[] = [];
    const pacer = new Pacer();
    const provider = {
      session: async () => ({
        run: async (_work: unknown, maxQueue?: number, limits?: CallLimits) => {
          runs.push({ maxQueue, limits });
          return { lists: [] };
        },
      }),
      pacer: () => pacer,
      setSignedIn: (value: boolean | null) => calls.push(`signed_in:${String(value)}`),
      showOnScreen: (url: string) => calls.push(`show:${url}`),
    } as unknown as SessionProvider;
    return { provider, runs, calls, pacer };
  }

  test("the router ties a flow's browser work to the call's deadline and abort signal", async () => {
    const { provider, runs } = recordingProvider();
    const controller = new AbortController();
    const router = createRouter(provider, () => 5_000_000);
    const out = await router.call(
      getTool("list_lists")!,
      {},
      { id: "call-1", deadline_ms: 225_000, signal: controller.signal },
    );
    expect(out).toEqual({ data: { lists: [] } });
    expect(runs).toEqual([
      { maxQueue: undefined, limits: { signal: controller.signal, deadlineAt: 5_225_000 } },
    ]);
  });

  test("forCall passes everything else through unchanged", async () => {
    const { provider, runs, calls, pacer } = recordingProvider();
    const limits = { deadlineAt: 42 };
    const scoped = forCall(provider, limits);
    expect(scoped.pacer()).toBe(pacer);
    scoped.setSignedIn(true);
    scoped.showOnScreen("https://www.amazon.com/dp/B0FAKE0001");
    expect(calls).toEqual(["signed_in:true", "show:https://www.amazon.com/dp/B0FAKE0001"]);
    const session = await scoped.session();
    await session.run(async () => "x", 2);
    expect(runs).toEqual([{ maxQueue: 2, limits }]);
  });
});

test("an offer id outlives a full burst window, so a wait for the budget does not kill it", () => {
  // Hardcoded on purpose: the lifetime must stay above the 10 minute burst window.
  expect(OFFER_TOKEN_TTL_MS).toBe(30 * 60_000);
});

describe("this computer's caps", () => {
  test("come from the config when it has a pacing object, and are reported", () => {
    const controller = createBrowserController({
      config: sampleConfig({ pacing: { burst: { loads: 24 }, all: { per_hour: 45 } } }),
      paths: tmpPaths(),
      log: nullLogger(),
    });
    expect(controller.pacer().limits.burst).toEqual({ loads: 24, windowMs: 600_000 });
    expect(controller.pacer().limits.global).toEqual({ perHour: 45, perDay: 200 });
    expect(controller.pacingSummary?.()).toEqual({ loads_left: 24 });
    expect(controller.status().burst).toEqual({ cap: 24, window_s: 600, used_at: [] });
  });

  test("are the shipped defaults without one", () => {
    const controller = createBrowserController({
      config: sampleConfig(),
      paths: tmpPaths(),
      log: nullLogger(),
    });
    expect(controller.pacer().limits.burst.loads).toBe(16);
    expect(controller.pacer().limits.global).toEqual({ perHour: 30, perDay: 200 });
    expect(controller.pacingSummary?.()).toEqual({ loads_left: 16 });
  });
});

test("when one page type's own cap is what binds, the refusal does not claim room it lacks", () => {
  // This computer's owner lowered product pages to 15 per hour. Fifteen product loads over
  // 50 minutes use that up while the caps across types still have room.
  const c = clock();
  const pacer = new Pacer({ now: c.now, caps: { product: { perHour: 15 } } });
  for (let i = 0; i < 15; i++) {
    pacer.record("product");
    c.advance(200_000);
  }
  expect(pacer.summary().loads_left).toBeGreaterThanOrEqual(4);
  const { ctx } = context(pacer, c.now);
  const error = refusal(() => requireBudget(ctx, { cart: 2, product: 2 }));
  expect(error.payload.code).toBe("throttled");
  // Two product loads fit once the two oldest are an hour old: the second was at 200 s,
  // and now is 3000 s.
  expect(error.payload.retry_after_s).toBe(800);
  // The two cart loads fit; neither product load does.
  expect(error.payload.details).toEqual({ needed: 4, available: 2, limited_by: "product" });
  expect(error.payload.message).toBe(
    "this action needs 4 page loads and only 2 fit the pacing budget right now (the product page cap is what limits it); all 4 fit in 800 s",
  );
});

describe("settle", () => {
  const timed = async (ms: number): Promise<number> => {
    const started = performance.now();
    await settle(ms);
    return performance.now() - started;
  };

  test("waits the full time unless the end-to-end suite scaled it down", async () => {
    expect(await timed(120)).toBeGreaterThanOrEqual(110);
    setSettleScaleForTests(0.1);
    try {
      expect(await timed(600)).toBeLessThan(300);
    } finally {
      setSettleScaleForTests(1);
    }
    expect(await timed(120)).toBeGreaterThanOrEqual(110);
  });

  test("the scale can only shorten a wait: anything else resets it to the full time", async () => {
    for (const bad of [0, -1, 2, 50, Number.NaN, Number.POSITIVE_INFINITY]) {
      setSettleScaleForTests(0.1);
      setSettleScaleForTests(bad);
      expect(await timed(100), String(bad)).toBeGreaterThanOrEqual(90);
    }
    setSettleScaleForTests(1);
  });
});

describe("readBack", () => {
  test("passes a successful read through untouched", async () => {
    await expect(readBack(async () => ({ lines: 2 }))).resolves.toEqual({ lines: 2 });
  });

  test("a challenge on the read-back keeps its code and says the click was already made", async () => {
    const challenge = new RfError("needs_human", "Amazon showed a soft challenge page", {
      kind: "soft_challenge",
      details: { while_opening: "/gp/cart/view.html", seen: "redirect" },
    });
    const error = await readBack(async () => {
      throw challenge;
    }, "the offer's Add to Cart control").then(
      () => null,
      (e: unknown) => e as RfError,
    );
    expect(error?.payload).toEqual({
      code: "needs_human",
      message:
        "Amazon showed a soft challenge page; the offer's Add to Cart control had already been clicked, so the change may have been made: read the current state before trying again",
      kind: "soft_challenge",
      details: { while_opening: "/gp/cart/view.html", seen: "redirect", write: "unverified" },
    });
  });

  test("a cap hit on the read-back keeps its retry time", async () => {
    const error = await readBack(async () => {
      throw new RfError("throttled", "pacing limit reached (hourly_cap)", { retry_after_s: 120 });
    }).then(
      () => null,
      (e: unknown) => e as RfError,
    );
    expect(error?.payload.code).toBe("throttled");
    expect(error?.payload.retry_after_s).toBe(120);
    expect(error?.payload.details).toEqual({ write: "unverified" });
    expect(error?.payload.message).toMatch(
      /^pacing limit reached \(hourly_cap\); the control for this change had already been clicked/,
    );
  });

  test("an unexpected failure becomes an internal error that still says so, without its own text", async () => {
    const error = await readBack(async () => {
      throw new Error("path /home/someone/leak");
    }).then(
      () => null,
      (e: unknown) => e as RfError,
    );
    expect(error).toBeInstanceOf(RfError);
    expect(error?.payload.code).toBe("internal");
    expect(error?.payload.details).toEqual({ write: "unverified" });
    expect(JSON.stringify(error?.payload)).not.toContain("leak");
    expect(error?.payload.message).toMatch(/had already been clicked/);
  });
});
