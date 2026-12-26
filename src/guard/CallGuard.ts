import { escapeXml } from "../twiml.js";

/**
 * Call guard: keeps a public demo number from draining the Twilio balance.
 *
 *  - per-caller daily call limit (phone number or browser identity)
 *  - global cap on simultaneous calls
 *  - global daily call cap
 *  - rate limit on browser call tokens, per IP address
 *
 * The maximum call length is enforced by CallSession (see maxCallSeconds).
 *
 * Counters are in memory and reset at midnight UTC or on restart. That is
 * deliberate: it is a budget fuse for a single demo server, not billing.
 */

export interface CallGuardLimits {
  maxCallsPerCallerPerDay: number;
  maxConcurrentCalls: number;
  maxCallsPerDay: number;
  tokensPerIpPerHour: number;
}

export type GuardVerdict =
  | { ok: true }
  | { ok: false; reason: "caller_limit" | "busy" | "daily_cap" };

export class CallGuard {
  private day = "";
  private callsToday = 0;
  private readonly perCaller = new Map<string, number>();
  private readonly active = new Set<string>();
  private readonly tokenHits = new Map<string, number[]>();

  constructor(
    readonly limits: CallGuardLimits,
    private readonly now: () => number = Date.now,
  ) {}

  /** Should a new call from `caller` be answered? Does not count it. */
  check(caller: string): GuardVerdict {
    this.rollDay();
    if (this.active.size >= this.limits.maxConcurrentCalls) return { ok: false, reason: "busy" };
    if (this.callsToday >= this.limits.maxCallsPerDay) return { ok: false, reason: "daily_cap" };
    if ((this.perCaller.get(normalise(caller)) ?? 0) >= this.limits.maxCallsPerCallerPerDay) {
      return { ok: false, reason: "caller_limit" };
    }
    return { ok: true };
  }

  /** A verified call has started (counted once per Call SID). */
  callStarted(callSid: string, caller: string): void {
    this.rollDay();
    if (this.active.has(callSid)) return;
    this.active.add(callSid);
    this.callsToday += 1;
    const key = normalise(caller);
    this.perCaller.set(key, (this.perCaller.get(key) ?? 0) + 1);
  }

  callEnded(callSid: string): void {
    this.active.delete(callSid);
  }

  /** Sliding one-hour window of browser token requests per IP. */
  allowToken(ip: string): boolean {
    const t = this.now();
    const hourAgo = t - 3_600_000;
    const hits = (this.tokenHits.get(ip) ?? []).filter((h) => h > hourAgo);
    if (hits.length >= this.limits.tokensPerIpPerHour) {
      this.tokenHits.set(ip, hits);
      return false;
    }
    hits.push(t);
    this.tokenHits.set(ip, hits);
    if (this.tokenHits.size > 10_000) this.pruneTokens(hourAgo);
    return true;
  }

  get activeCalls(): number {
    return this.active.size;
  }

  private rollDay(): void {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.callsToday = 0;
      this.perCaller.clear();
    }
  }

  private pruneTokens(hourAgo: number): void {
    for (const [ip, hits] of this.tokenHits) {
      if (!hits.some((h) => h > hourAgo)) this.tokenHits.delete(ip);
    }
  }
}

function normalise(caller: string): string {
  return caller.trim().toLowerCase() || "anonymous";
}

/** TwiML for a call the guard turned away. */
export function guardTwiml(verdict: Exclude<GuardVerdict, { ok: true }>, offShiftLine: string): string {
  if (verdict.reason === "caller_limit") {
    // A short spoken line, so a real caller knows why; then hang up.
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(offShiftLine)}</Say><Hangup/></Response>`;
  }
  // Busy or over the daily cap: reject without answering, which costs nothing.
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>`;
}
