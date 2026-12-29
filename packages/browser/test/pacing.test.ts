import { expect, test } from "vitest";
import {
  BURST_CAP,
  CAP_CEILINGS,
  DEFAULT_CAPS,
  GLOBAL_CAPS,
  DEFAULT_COOLDOWN_MS,
  MAX_GAP_MS,
  MIN_GAP_MS,
  Pacer,
  RESUME_GUARD_MS,
} from "../src/pacing.ts";

function clock(start = 1_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test("the shipped caps are the level one computer ran clean, and two computers stay under the one observed trigger", () => {
  // Hardcoded on purpose: these are the numbers the production logs support, and moving
  // one is a deliberate, reviewed change. One computer ran 16 loads in 10 minutes and 30
  // in an hour without friction; about 80 loads an hour drew a checkpoint once. An account
  // is usually driven from two computers, so two full budgets must stay below that.
  expect(BURST_CAP).toEqual({ loads: 16, windowMs: 600_000 });
  expect(GLOBAL_CAPS).toEqual({ perHour: 30, perDay: 200 });
  expect(2 * GLOBAL_CAPS.perHour).toBeLessThan(80);
  expect(MIN_GAP_MS).toBeGreaterThanOrEqual(5000);
});

test("no store page type binds below the caps across types; third-party price pages keep their own", () => {
  // Hardcoded on purpose, with a membership assertion: a new page type must be given its
  // caps deliberately. A type's own cap used to refuse a caller for 40 to 50 minutes while
  // the caps across types still had room, and nothing observed says the mix matters.
  expect(DEFAULT_CAPS).toEqual({
    search: { perHour: 30, perDay: 200 },
    product: { perHour: 30, perDay: 200 },
    offers: { perHour: 30, perDay: 200 },
    reviews: { perHour: 30, perDay: 200 },
    account: { perHour: 30, perDay: 200 },
    cart: { perHour: 30, perDay: 200 },
    list: { perHour: 30, perDay: 200 },
    price_history: { perHour: 6, perDay: 30 },
  });
  expect(Object.keys(DEFAULT_CAPS).sort()).toEqual([
    "account",
    "cart",
    "list",
    "offers",
    "price_history",
    "product",
    "reviews",
    "search",
  ]);
  for (const caps of Object.values(DEFAULT_CAPS)) {
    expect(caps.perHour).toBeLessThanOrEqual(GLOBAL_CAPS.perHour);
    expect(caps.perDay).toBeLessThanOrEqual(GLOBAL_CAPS.perDay);
  }
});

test("the ceilings an owner may raise the caps to are these and no higher", () => {
  // Hardcoded on purpose: raising a ceiling is a deliberate, reviewed change. Above the
  // defaults nothing is known to be safe; the ceilings only bound an owner's own trial.
  expect(CAP_CEILINGS).toEqual({ burstLoads: 40, perHour: 90, perDay: 800 });
  expect(BURST_CAP.windowMs).toBe(600_000);
});

test("gaps are jittered between the bounds", () => {
  const c = clock();
  const low = new Pacer({ now: c.now, random: () => 0 });
  low.record("product");
  const a = low.plan("product");
  expect(a).toEqual({ ok: true, waitMs: MIN_GAP_MS });
  const high = new Pacer({ now: c.now, random: () => 0.999999 });
  high.record("product");
  const b = high.plan("product");
  expect(b.ok && b.waitMs).toBeGreaterThan(MAX_GAP_MS - 5);
  expect(b.ok && b.waitMs).toBeLessThanOrEqual(MAX_GAP_MS);
});

test("no wait when the last load is old", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  p.record("search");
  c.advance(60_000);
  expect(p.plan("search")).toEqual({ ok: true, waitMs: 0 });
});

test("hourly cap refuses and recovers", () => {
  const c = clock();
  const p = new Pacer({ now: c.now, caps: { reviews: { perHour: 3, perDay: 100 } } });
  for (let i = 0; i < 3; i++) {
    p.record("reviews");
    c.advance(10_000);
  }
  const refused = p.plan("reviews");
  expect(refused.ok).toBe(false);
  expect(!refused.ok && refused.reason).toBe("hourly_cap");
  expect(p.budget().reviews).toEqual({ hour_left: 0, day_left: 97 });
  expect(p.budget().all).toEqual({
    hour_left: GLOBAL_CAPS.perHour - 3,
    day_left: GLOBAL_CAPS.perDay - 3,
  });
  c.advance(3_600_000);
  expect(p.plan("reviews").ok).toBe(true);
});

test("daily cap refuses", () => {
  const c = clock();
  const p = new Pacer({ now: c.now, caps: { search: { perHour: 100, perDay: 2 } } });
  p.record("search");
  c.advance(2 * 3_600_000);
  p.record("search");
  c.advance(2 * 3_600_000);
  const refused = p.plan("search");
  expect(!refused.ok && refused.reason).toBe("daily_cap");
});

test("cool-down blocks every page type until it expires", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  p.coolDown("captcha");
  for (const type of ["search", "product", "cart", "none"] as const) {
    const d = p.plan(type);
    expect(!d.ok && d.reason).toBe("cooling_down");
  }
  expect(p.state.coolDownReason).toBe("captcha");
  c.advance(DEFAULT_COOLDOWN_MS + 1);
  expect(p.plan("search").ok).toBe(true);
});

test("resume ends the cool-down of a soft challenge, and only that", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  expect(p.resume()).toEqual({ resumed: false, why: "not_cooling_down", waitMs: 0 });
  p.coolDown("soft_challenge");
  expect(p.plan("cart").ok).toBe(false);
  expect(p.resume()).toEqual({ resumed: true });
  expect(p.plan("cart").ok).toBe(true);
  for (const reason of ["captcha", "sign_in", "interstitial", "throttled"]) {
    const other = new Pacer({ now: c.now });
    other.coolDown(reason);
    expect(other.resume()).toMatchObject({ resumed: false, why: "other_reason" });
    expect(other.plan("cart").ok).toBe(false);
  }
});

test("a check that comes back soon after a resume runs its full cool-down, also after a restart", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  p.coolDown("soft_challenge");
  p.resume();
  c.advance(RESUME_GUARD_MS - 1);
  p.coolDown("soft_challenge");
  // The state is kept on disk between runs.
  const again = new Pacer({ now: c.now, state: JSON.parse(JSON.stringify(p.state)) });
  expect(again.resume()).toEqual({ resumed: false, why: "too_soon", waitMs: DEFAULT_COOLDOWN_MS });
  c.advance(DEFAULT_COOLDOWN_MS + 1);
  expect(again.plan("cart").ok).toBe(true);
  // The next check is a new one.
  again.coolDown("soft_challenge");
  expect(again.resume()).toEqual({ resumed: true });
});

test("an unknown page type fails closed", () => {
  const p = new Pacer();
  expect(p.plan("bogus" as never).ok).toBe(false);
});

test("account friction pages are recognized and nothing else is", async () => {
  const { accountFriction } = await import("../src/session.ts");
  expect(accountFriction("https://www.amazon.com/checkpoint/continue")).toBe("soft_challenge");
  expect(accountFriction("https://www.amazon.com/errors/validateCaptcha?x=1")).toBe("captcha");
  expect(accountFriction("https://www.amazon.com/dp/B0FAKE0001")).toBeNull();
  expect(accountFriction("https://www.example.com/checkpoint/continue")).toBeNull();
  expect(accountFriction("not a url")).toBeNull();
});

test("the global cap bounds all page types together", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  const types = ["search", "product", "cart", "list"] as const;
  // One load every 100 s: never more than 6 in any 10 minutes, so the burst cap has room
  // and the cap across types is what refuses.
  for (let i = 0; i < GLOBAL_CAPS.perHour; i++) {
    p.record(types[i % types.length]!);
    c.advance(100_000);
  }
  expect(p.burst().used_at.length).toBeLessThan(BURST_CAP.loads);
  const refused = p.plan("account");
  expect(!refused.ok && refused.reason).toBe("hourly_cap");
  // The oldest load leaves the hour 600 s from now (30 loads, 100 s apart, the last 100 s ago).
  expect(!refused.ok && refused.retryAfterMs).toBe(600_000);
  expect(p.plan("none").ok).toBe(true);
});

test("headroom counts down with loads and is zero while cooling down", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  expect(p.headroom("cart")).toBe(BURST_CAP.loads);
  p.record("cart");
  p.record("product");
  expect(p.headroom("cart")).toBe(BURST_CAP.loads - 2);
  p.coolDown("captcha");
  expect(p.headroom("cart")).toBe(0);
});

/** The load times of one real-shaped session, in seconds from its first load. */
const SESSION_S = [0, 8, 19, 29, 34, 40] as const;
const SESSION_TYPES = ["search", "search", "product", "offers", "product", "product"] as const;

function afterSession(options: ConstructorParameters<typeof Pacer>[0] = {}) {
  const c = clock();
  const p = new Pacer({ ...options, now: c.now });
  let at = 0;
  SESSION_S.forEach((s, i) => {
    c.advance((s - at) * 1000);
    at = s;
    p.record(SESSION_TYPES[i]!);
  });
  return { c, p, at };
}

/** A computer whose burst cap the six-load session fills exactly. */
const SIX = { burst: { loads: 6 } } as const;

test("waitFor is the exact time until the needed loads fit the burst window", () => {
  const { c, p } = afterSession(SIX);
  c.advance(14_000); // 54 s after the first load
  expect(p.headroom("cart")).toBe(0);
  // Four loads fit once the four oldest have left the 10 minute window: the fourth was at
  // 29 s, so at 629 s, which is 575 s from now.
  expect(p.waitFor({ cart: 2, product: 2 })).toBe(575_000);
  // One load fits as soon as the oldest leaves: at 600 s.
  expect(p.waitFor({ search: 1 })).toBe(546_000);
  c.advance(574_999);
  expect(p.waitFor({ cart: 2, product: 2 })).toBe(1);
  c.advance(1);
  expect(p.waitFor({ cart: 2, product: 2 })).toBe(0);
  expect(p.headroom("cart")).toBe(4);
});

test("waitFor agrees with plan: a load is refused until the wait has passed", () => {
  const { c, p } = afterSession(SIX);
  const wait = p.waitFor({ search: 1 });
  expect(wait).toBeGreaterThan(0);
  c.advance(wait! - 1);
  expect(p.plan("search").ok).toBe(false);
  c.advance(1);
  expect(p.plan("search").ok).toBe(true);
});

test("waitFor is 0 with room, covers the cool-down and is null when it can never fit", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  expect(p.waitFor({ cart: 2, product: 2 })).toBe(0);
  expect(p.waitFor({})).toBe(0);
  expect(p.waitFor({ cart: BURST_CAP.loads + 1 })).toBeNull();
  expect(p.waitFor({ bogus: 1 } as never)).toBeNull();
  expect(p.waitFor({ cart: 1.5 })).toBeNull();
  expect(p.waitFor({ cart: -1 })).toBeNull();
  p.coolDown("captcha");
  expect(p.waitFor({ cart: 1 })).toBe(DEFAULT_COOLDOWN_MS);
  expect(p.waitFor({})).toBe(DEFAULT_COOLDOWN_MS);
});

test("waitFor follows the hourly cap when that is what binds", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  // One load every 100 s: never more than 6 in any 10 minutes, 30 in 50 minutes.
  for (let i = 0; i < GLOBAL_CAPS.perHour; i++) {
    p.record(i % 2 === 0 ? "product" : "cart");
    c.advance(100_000);
  }
  // Now 3000 s after the first load. Two more fit once the two oldest are an hour old:
  // the second was at 100 s, so at 3700 s.
  expect(p.waitFor({ list: 2 })).toBe(700_000);
});

test("waitFor counts a type's own cap", () => {
  const c = clock();
  const p = new Pacer({ now: c.now, caps: { price_history: { perHour: 2 } } });
  p.record("price_history");
  c.advance(60_000);
  p.record("price_history");
  c.advance(60_000);
  expect(p.waitFor({ search: 1 })).toBe(0);
  expect(p.waitFor({ price_history: 1 })).toBe(3_600_000 - 120_000);
  expect(p.waitFor({ price_history: 3 })).toBeNull();
});

test("overrides raise the burst and global caps for one computer; defaults do not move", () => {
  const { c, p } = afterSession({ burst: { loads: 24 }, global: { perHour: 45 } });
  c.advance(14_000);
  expect(p.limits.burst).toEqual({ loads: 24, windowMs: BURST_CAP.windowMs });
  expect(p.limits.global).toEqual({ perHour: 45, perDay: GLOBAL_CAPS.perDay });
  expect(p.waitFor({ cart: 2, product: 2 })).toBe(0);
  expect(p.headroom("cart")).toBe(18);
  expect(p.budget().all).toEqual({ hour_left: 39, day_left: GLOBAL_CAPS.perDay - 6 });
  expect(new Pacer().limits.burst.loads).toBe(BURST_CAP.loads);
  expect(new Pacer().limits.global).toEqual(GLOBAL_CAPS);
});

test("a cap override that is not a whole number of at least 0 keeps the default", () => {
  for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5, "9", null]) {
    const p = new Pacer({
      burst: { loads: bad as never },
      global: { perHour: bad as never, perDay: bad as never },
      caps: { cart: { perHour: bad as never, perDay: bad as never } },
    });
    expect(p.limits.burst.loads, String(bad)).toBe(BURST_CAP.loads);
    expect(p.limits.global, String(bad)).toEqual(GLOBAL_CAPS);
    expect(p.limits.caps.cart, String(bad)).toEqual(DEFAULT_CAPS.cart);
  }
});

test("an override for an unknown page type does not make that type loadable", () => {
  const p = new Pacer({ caps: { bogus: { perHour: 10, perDay: 10 } } as never });
  expect(p.plan("bogus" as never).ok).toBe(false);
  expect(p.headroom("bogus" as never)).toBe(0);
});

test("summary says how many loads fit now and when one more does", () => {
  const c = clock();
  const p = new Pacer({ now: c.now });
  expect(p.summary()).toEqual({ loads_left: BURST_CAP.loads });
  p.record("search");
  c.advance(30_000);
  expect(p.summary()).toEqual({ loads_left: BURST_CAP.loads - 1, next_free_in_s: 570 });
  const full = afterSession(SIX);
  full.c.advance(14_000);
  expect(full.p.summary()).toEqual({ loads_left: 0, next_free_in_s: 546 });
  full.p.coolDown("captcha");
  expect(full.p.summary()).toEqual({ loads_left: 0, next_free_in_s: DEFAULT_COOLDOWN_MS / 1000 });
});

test("burst reports the window and the loads still inside it", () => {
  const { c, p } = afterSession();
  const first = c.now() - 40_000;
  expect(p.burst()).toEqual({
    cap: BURST_CAP.loads,
    window_s: 600,
    used_at: SESSION_S.map((s) => first + s * 1000),
  });
  c.advance(600_000 - 40_000 + 8_000); // 608 s after the first load: two have left
  expect(p.burst().used_at).toHaveLength(4);
});

test("window bounds: only a plain, plausible rectangle is accepted", async () => {
  const { sanitizeBounds } = await import("../src/attach.ts");
  expect(sanitizeBounds({ width: 1728, height: 1079, left: 0, top: 38 })).toEqual({
    width: 1728,
    height: 1079,
    left: 0,
    top: 38,
  });
  // Fractions are rounded; a missing position is the screen's origin.
  expect(sanitizeBounds({ width: 2560.4, height: 1392.6 })).toEqual({
    width: 2560,
    height: 1393,
    left: 0,
    top: 0,
  });
  // A second monitor to the left has a negative origin.
  expect(sanitizeBounds({ width: 1920, height: 1040, left: -1920, top: 0 })?.left).toBe(-1920);
  for (const bad of [
    null,
    undefined,
    "1280x900",
    {},
    { width: 100, height: 900 },
    { width: 1280, height: 100 },
    { width: 99_999, height: 900 },
    { width: Number.NaN, height: 900 },
    { width: "1280", height: 900 },
    { width: 1280, height: 900, left: 999_999 },
    { width: 1280, height: 900, top: "0" },
  ]) {
    expect(sanitizeBounds(bad), JSON.stringify(bad)).toBeNull();
  }
});
