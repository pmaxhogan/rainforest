import { RfError } from "@rainforest/core";
import type { Pacer, PageType } from "./pacing.ts";

/**
 * Pacing for ONE tool call: may this page load start now, after a short wait, or not at
 * all?
 *
 * A cap frees a load at a known time. When that time was a few seconds away the caller
 * used to be refused anyway, and had to notice, wait and call again: production logs show
 * refusals with waits of 1, 2, 9 and 14 seconds, one of them after the call had already
 * spent a page load. A short wait now happens here, inside the call. Nothing about what the
 * store sees changes: the same loads happen at the same earliest moments the caps allow.
 *
 * What is never waited out: a cool-down (that is friction, not a budget), a wait longer
 * than MAX_PACING_WAIT_MS in total for the call, and a wait that would not leave the call
 * DEADLINE_RESERVE_MS for its own work before its deadline. Those are refused as before,
 * with the exact time to retry after.
 */

/** The most one call waits for the pacing budget, over all of its page loads together. */
export const MAX_PACING_WAIT_MS = 60_000;

/**
 * What a call must still have left for its own work after a pacing wait. A tool call's
 * deadline is 225 s and the slowest flow takes about 45 s; a call that waited in the queue
 * behind others has less, and is refused instead of being made to time out.
 */
export const DEADLINE_RESERVE_MS = 90_000;

/** Added to each wait: a timer may fire a moment early, and the pacer's windows are exact. */
const WAIT_PAD_MS = 50;

/** The limits of the tool call a unit of browser work belongs to. */
export interface CallLimits {
  /** Aborted once the caller has stopped waiting for this call. */
  signal?: AbortSignal;
  /** Epoch ms at which the caller stops waiting. */
  deadlineAt?: number;
}

export interface AdmissionOptions {
  pacer: Pacer;
  limits?: CallLimits;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Told about every wait that is made. Diagnostics only: a throwing receiver is ignored. */
  onWait?: (wait: { ms: number; why: string }) => void;
}

export class Admission {
  readonly #options: AdmissionOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #waitedMs = 0;

  constructor(options: AdmissionOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** How long this call has waited for the pacing budget so far. */
  get waitedMs(): number {
    return this.#waitedMs;
  }

  /**
   * Return when a load of `type` may start: after the gap since the last load, and after
   * a short wait for a cap when a call may make one. Throws `throttled` otherwise. The
   * caller records the load.
   */
  async admit(type: PageType): Promise<void> {
    for (;;) {
      const plan = this.#options.pacer.plan(type);
      if (plan.ok) {
        if (plan.waitMs > 0) await this.#sleep(plan.waitMs);
        return;
      }
      // A refusal that names no wait is refused, never asked again at once.
      if (
        plan.reason !== "cooling_down" &&
        plan.retryAfterMs > 0 &&
        (await this.wait(plan.retryAfterMs, `${type} load (${plan.reason})`))
      )
        continue;
      this.#options.log?.(`pacing refused a ${type} load (${plan.reason})`);
      throw new RfError("throttled", `pacing limit reached (${plan.reason})`, {
        retry_after_s: Math.ceil(plan.retryAfterMs / 1000),
        details: { reason: plan.reason, page_type: type },
      });
    }
  }

  /**
   * Wait `waitMs` for the pacing budget, when this call may. Resolves false, without
   * waiting, when it may not (the caller then refuses), and true once the wait is over or
   * when there was nothing to wait for.
   */
  async wait(waitMs: number, why: string): Promise<boolean> {
    if (typeof waitMs !== "number" || !Number.isFinite(waitMs)) return false;
    if (waitMs <= 0) return true;
    const { signal, deadlineAt } = this.#options.limits ?? {};
    if (signal?.aborted) return false;
    if (this.#waitedMs + waitMs > MAX_PACING_WAIT_MS) return false;
    if (deadlineAt !== undefined && this.#now() + waitMs + DEADLINE_RESERVE_MS > deadlineAt)
      return false;
    this.#waitedMs += waitMs;
    this.#options.log?.(`pacing wait ${Math.ceil(waitMs / 1000)} s for a ${why}`);
    try {
      this.#options.onWait?.({ ms: waitMs, why });
    } catch {
      // Diagnostics must never fail a call.
    }
    await this.#sleep(waitMs + WAIT_PAD_MS);
    // The caller gave up while this call waited: nothing may load for it any more.
    if (signal?.aborted) throw new RfError("timeout", "the tool call exceeded its deadline");
    return true;
  }
}
