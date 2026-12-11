import { describe, expect, test } from "vitest";
import { RfError } from "@rainforest/core";
import {
  Admission,
  DEADLINE_RESERVE_MS,
  MAX_PACING_WAIT_MS,
  type CallLimits,
} from "../src/admission.ts";
import { MIN_GAP_MS, Pacer } from "../src/pacing.ts";

const WINDOW_MS = 600_000;

/** One call's admission over a pacer, with a clock that only a sleep moves. */
function rig(
  pacerOptions: ConstructorParameters<typeof Pacer>[0] = {},
  limits: (now: () => number) => CallLimits = () => ({}),
) {
  let t = 1_000_000_000;
  const now = (): number => t;
  const slept: number[] = [];
  const lines: string[] = [];
  const waits: { ms: number; why: string }[] = [];
  let duringSleep: (() => void) | null = null;
  const sleep = async (ms: number): Promise<void> => {
    slept.push(ms);
    t += ms;
    duringSleep?.();
  };
  const pacer = new Pacer({ ...pacerOptions, now, random: () => 0 });
  const admission = new Admission({
    pacer,
    limits: limits(now),
    now,
    sleep,
    log: (line) => lines.push(line),
    onWait: (wait) => waits.push(wait),
  });
  return {
    pacer,
    admission,
    slept,
    lines,
    waits,
    now,
    advance: (ms: number) => (t += ms),
    onSleep: (fn: () => void) => (duringSleep = fn),
  };
}

/** A computer that allows one load per 10 minutes, whose one load leaves in `waitS`. */
function oneLoadLeavingIn(waitS: number, limits?: (now: () => number) => CallLimits) {
  const r = rig({ burst: { loads: 1 } }, limits);
  r.pacer.record("search");
  r.advance(WINDOW_MS - waitS * 1000);
  return r;
}

async function refusal(run: Promise<unknown>): Promise<RfError> {
  try {
    await run;
  } catch (error) {
    if (error instanceof RfError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("the limits are these", () => {
  // Hardcoded on purpose. A call may wait a minute for the pacing budget; a tool call's
  // deadline is 225 s and the slowest flow takes about 45 s, so 90 s stay reserved for it.
  expect(MAX_PACING_WAIT_MS).toBe(60_000);
  expect(DEADLINE_RESERVE_MS).toBe(90_000);
});

describe("admit", () => {
  test("with room, the only wait is the gap since the last load", async () => {
    const r = rig();
    r.pacer.record("product");
    await r.admission.admit("product");
    expect(r.slept).toEqual([MIN_GAP_MS]);
    expect(r.admission.waitedMs).toBe(0);
    expect(r.waits).toEqual([]);
  });

  test("a cap that frees a load in a few seconds is waited out, not refused", async () => {
    const r = oneLoadLeavingIn(14);
    await r.admission.admit("search");
    // The wait itself (with a small pad so a timer that fires early cannot fall short),
    // then no gap: the last load was ten minutes ago.
    expect(r.slept).toEqual([14_050]);
    expect(r.admission.waitedMs).toBe(14_000);
    expect(r.waits).toEqual([{ ms: 14_000, why: "search load (hourly_cap)" }]);
    expect(r.lines).toEqual(["pacing wait 14 s for a search load (hourly_cap)"]);
    // The pacer agrees that the load fits now.
    expect(r.pacer.plan("search")).toEqual({ ok: true, waitMs: 0 });
  });

  test("a wait longer than a call may absorb is refused at once, with the exact time", async () => {
    const r = oneLoadLeavingIn(61);
    const error = await refusal(r.admission.admit("search"));
    expect(error.payload).toEqual({
      code: "throttled",
      message: "pacing limit reached (hourly_cap)",
      retry_after_s: 61,
      details: { reason: "hourly_cap", page_type: "search" },
    });
    expect(r.slept).toEqual([]);
    expect(r.lines).toEqual(["pacing refused a search load (hourly_cap)"]);
  });

  // Hardcoded on purpose: the waits production callers were refused with. Every one of the
  // short ones cost the caller a failed call and a retry for a wait of under a minute.
  test.each([1, 2, 9, 11, 14, 15, 19, 29, 35, 55, 60])(
    "a refusal seen in production with a %i s wait is now waited out",
    async (waitS) => {
      const r = oneLoadLeavingIn(waitS);
      await r.admission.admit("search");
      expect(r.admission.waitedMs).toBe(waitS * 1000);
    },
  );

  test.each([189, 579, 967, 2023, 2550, 3145])(
    "a refusal seen in production with a %i s wait is still a refusal",
    async (waitS) => {
      // An hourly cap this time, so the wait can be longer than the burst window.
      const r = rig({ global: { perHour: 1 } });
      r.pacer.record("search");
      r.advance(3_600_000 - waitS * 1000);
      const error = await refusal(r.admission.admit("search"));
      expect(error.payload.code).toBe("throttled");
      expect(error.payload.retry_after_s).toBe(waitS);
      expect(r.slept).toEqual([]);
    },
  );

  test("a cool-down is never waited out, however short", async () => {
    const r = rig();
    r.pacer.coolDown("soft_challenge", 5000);
    const error = await refusal(r.admission.admit("search"));
    expect(error.payload).toEqual({
      code: "throttled",
      message: "pacing limit reached (cooling_down)",
      retry_after_s: 5,
      details: { reason: "cooling_down", page_type: "search" },
    });
    expect(r.slept).toEqual([]);
  });

  test("a refusal that carries no wait is a refusal: it is never retried at once", async () => {
    // The pacer always names a wait of at least a second. If one ever did not, waiting
    // "0 ms" and asking again would spin without ever yielding.
    let asked = 0;
    const stubborn = {
      plan: () => {
        asked++;
        return { ok: false, reason: "hourly_cap", retryAfterMs: 0 } as const;
      },
    } as unknown as Pacer;
    const admission = new Admission({ pacer: stubborn, now: () => 0, sleep: async () => {} });
    const error = await refusal(admission.admit("search"));
    expect(error.payload.code).toBe("throttled");
    expect(asked).toBe(1);
  });

  test("an unknown page type is refused, never waited for", async () => {
    const r = rig();
    const error = await refusal(r.admission.admit("bogus" as never));
    expect(error.payload.code).toBe("throttled");
    expect(r.slept).toEqual([]);
  });
});

describe("wait", () => {
  test("the waits of one call add up to at most a minute", async () => {
    const r = rig();
    expect(await r.admission.wait(40_000, "first")).toBe(true);
    expect(await r.admission.wait(40_000, "second")).toBe(false);
    expect(await r.admission.wait(20_000, "third")).toBe(true);
    expect(await r.admission.wait(1000, "fourth")).toBe(false);
    expect(r.admission.waitedMs).toBe(60_000);
    expect(r.slept).toEqual([40_050, 20_050]);
  });

  test("a call with too little time left is refused instead of made to time out", async () => {
    const short = rig({}, (now) => ({ deadlineAt: now() + 20_000 + DEADLINE_RESERVE_MS - 1 }));
    expect(await short.admission.wait(20_000, "x")).toBe(false);
    expect(short.slept).toEqual([]);
    const enough = rig({}, (now) => ({ deadlineAt: now() + 20_000 + DEADLINE_RESERVE_MS }));
    expect(await enough.admission.wait(20_000, "x")).toBe(true);
  });

  test("time spent in the queue counts: the deadline is absolute", async () => {
    const r = rig({}, (now) => ({ deadlineAt: now() + 225_000 }));
    // Fresh, a full minute fits (60 + 90 <= 225) ...
    expect(await r.admission.wait(30_000, "x")).toBe(true);
    // ... but after two minutes behind other calls, half a minute no longer does.
    r.advance(120_000);
    expect(await r.admission.wait(30_000, "x")).toBe(false);
  });

  test("an aborted call does not wait", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const r = rig({}, () => ({ signal: aborted.signal }));
    expect(await r.admission.wait(5000, "x")).toBe(false);
    expect(r.slept).toEqual([]);
  });

  test("a call aborted while it waits ends as a timeout and loads nothing afterwards", async () => {
    const controller = new AbortController();
    const r = oneLoadLeavingIn(10, () => ({ signal: controller.signal }));
    r.onSleep(() => controller.abort());
    const error = await refusal(r.admission.admit("search"));
    expect(error.payload.code).toBe("timeout");
  });

  test("nothing to wait for is not a wait; a wait that is not a time is refused", async () => {
    const r = rig();
    expect(await r.admission.wait(0, "x")).toBe(true);
    expect(await r.admission.wait(-5, "x")).toBe(true);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "5" as never, undefined as never])
      expect(await r.admission.wait(bad, "x"), String(bad)).toBe(false);
    expect(r.slept).toEqual([]);
    expect(r.admission.waitedMs).toBe(0);
  });

  test("a receiver that throws does not fail the call", async () => {
    let t = 0;
    const admission = new Admission({
      pacer: new Pacer({ now: () => t }),
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      onWait: () => {
        throw new Error("diagnostics only");
      },
    });
    expect(await admission.wait(1000, "x")).toBe(true);
  });
});
