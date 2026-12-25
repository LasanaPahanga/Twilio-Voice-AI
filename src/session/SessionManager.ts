import type { CallSession } from "./CallSession.js";

/** Live calls by Call SID. */
export class SessionManager {
  private readonly sessions = new Map<string, CallSession>();

  add(callSid: string, session: CallSession): void {
    this.sessions.set(callSid, session);
  }

  get(callSid: string): CallSession | undefined {
    return this.sessions.get(callSid);
  }

  remove(callSid: string): void {
    this.sessions.delete(callSid);
  }

  get size(): number {
    return this.sessions.size;
  }

  /** End every live call (server shutdown). */
  async endAll(reason: string): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.end(reason)));
    this.sessions.clear();
  }
}
