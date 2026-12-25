/**
 * Sentence streamer: turns a stream of LLM tokens into speakable chunks.
 *
 * TTS sounds best with whole sentences, but waiting for a full sentence delays
 * the first audio. So the very first chunk of a reply is released early at a
 * clause boundary (a comma or dash) once it is long enough. After that, chunks
 * are whole sentences. Abbreviations such as "Mr." and "Dr." do not end a
 * sentence.
 */

const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "st", "jr", "sr", "mt", "no", "vs", "etc", "p.m", "a.m"]);

export interface SentenceStreamerOptions {
  /** Minimum length before the first chunk may be cut at a comma. */
  firstChunkMinChars?: number;
}

export class SentenceStreamer {
  private buffer = "";
  private emittedAny = false;
  private readonly firstChunkMinChars: number;

  constructor(opts: SentenceStreamerOptions = {}) {
    this.firstChunkMinChars = opts.firstChunkMinChars ?? 28;
  }

  /** Add a token; returns zero or more finished chunks. */
  push(token: string): string[] {
    this.buffer += token;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut < 0) break;
      const chunk = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (chunk) {
        out.push(chunk);
        this.emittedAny = true;
      }
    }
    return out;
  }

  /** Return whatever is left at the end of the reply. */
  flush(): string | null {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (rest) this.emittedAny = true;
    return rest || null;
  }

  reset(): void {
    this.buffer = "";
    this.emittedAny = false;
  }

  private findCut(): number {
    const b = this.buffer;
    // Sentence end: . ! ? or … followed by whitespace (we need the lookahead
    // char to know the sentence is really over).
    const re = /([.!?…]+["')\]]?)(\s+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(b))) {
      const end = m.index + m[1]!.length;
      if (m[1]!.startsWith(".") && this.isAbbreviation(b, m.index)) continue;
      if (m[1] === "." && /\d$/.test(b.slice(0, m.index)) && /^\d/.test(b.slice(end + m[2]!.length))) continue;
      return end + m[2]!.length;
    }
    // Early first chunk at a clause boundary.
    if (!this.emittedAny && b.length >= this.firstChunkMinChars) {
      const clause = /([,;:—–]|\s-\s)(\s+)/g;
      let last = -1;
      while ((m = clause.exec(b))) {
        if (m.index >= this.firstChunkMinChars - 10) {
          last = m.index + m[0].length;
          break;
        }
      }
      if (last > 0) return last;
    }
    return -1;
  }

  private isAbbreviation(text: string, dotIndex: number): boolean {
    const before = text.slice(0, dotIndex).match(/([A-Za-z.]+)$/)?.[1]?.toLowerCase();
    if (!before) return false;
    if (ABBREVIATIONS.has(before)) return true;
    // Single initials like "J." in "J. Edgar"
    return before.length === 1 && /[A-Z]/.test(text[dotIndex - 1] ?? "");
  }
}
