import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Caller memory: what the character remembers about a returning caller.
 *
 * Callers are keyed by a salted SHA-256 of their phone number, so raw numbers
 * are never written to disk. Each caller is one small JSON file; writes go to a
 * temp file first and are then renamed, so a crash cannot leave a half-written
 * record.
 */

export interface CallerMemory {
  callerKey: string;
  name?: string;
  facts: string[];
  callCount: number;
  firstCallAt: string;
  lastCallAt: string;
  /** Short summaries of past calls, newest last. */
  summaries: string[];
  /** Relationship progress carries over between calls. */
  trust: number;
  goalStage: number;
  goalComplete: boolean;
}

const MAX_FACTS = 12;
const MAX_SUMMARIES = 5;

export class CallerMemoryStore {
  constructor(
    private readonly dir: string,
    private readonly salt = "opal-switchboard",
  ) {}

  keyFor(phoneNumber: string): string {
    return crypto
      .createHash("sha256")
      .update(`${this.salt}:${phoneNumber.trim()}`)
      .digest("hex")
      .slice(0, 32);
  }

  private file(callerKey: string): string {
    return path.join(this.dir, "callers", `${callerKey}.json`);
  }

  async load(phoneNumber: string): Promise<CallerMemory | null> {
    try {
      const raw = await fs.readFile(this.file(this.keyFor(phoneNumber)), "utf8");
      return JSON.parse(raw) as CallerMemory;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async save(memory: CallerMemory): Promise<void> {
    const target = this.file(memory.callerKey);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const trimmed: CallerMemory = {
      ...memory,
      facts: dedupe(memory.facts).slice(-MAX_FACTS),
      summaries: memory.summaries.slice(-MAX_SUMMARIES),
    };
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(trimmed, null, 2), "utf8");
    await fs.rename(tmp, target);
  }

  newMemory(phoneNumber: string, now = new Date()): CallerMemory {
    return {
      callerKey: this.keyFor(phoneNumber),
      facts: [],
      callCount: 0,
      firstCallAt: now.toISOString(),
      lastCallAt: now.toISOString(),
      summaries: [],
      trust: 0,
      goalStage: 0,
      goalComplete: false,
    };
  }
}

function dedupe(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item.trim());
  }
  return out;
}
