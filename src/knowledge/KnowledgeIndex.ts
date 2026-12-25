import type { LoreDocument } from "../persona/persona.js";

/**
 * Knowledge index over the character's lore (the "RAG" box in the design).
 *
 * Lore is split into paragraph chunks and ranked with BM25. It runs in-process
 * with no embedding service, so retrieval adds well under a millisecond to a
 * voice turn. For a small, hand-written corpus like a character bible, lexical
 * ranking is accurate enough and fully deterministic for tests.
 */

export interface KnowledgeChunk {
  id: string;
  source: string;
  text: string;
}

export interface SearchHit extends KnowledgeChunk {
  score: number;
}

const STOPWORDS = new Set(
  "a an and are as at be but by do does did for from had has have he her hers him his how i if in into is it its me my no not of on or our she so that the their them then there they this to was we were what when where which who why will with you your yeah okay oh um uh like just".split(
    " ",
  ),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/'s$/, "").replace(/'/g, ""))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

/** Tiny suffix stemmer: enough to match "calls"/"calling"/"called". */
function stem(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

export class KnowledgeIndex {
  private chunks: KnowledgeChunk[] = [];
  private termFreqs: Map<string, number>[] = [];
  private docFreq = new Map<string, number>();
  private avgLen = 0;
  private lengths: number[] = [];

  constructor(docs: LoreDocument[]) {
    for (const doc of docs) {
      const paragraphs = doc.text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter((p) => p && !p.startsWith("#"));
      paragraphs.forEach((text, i) => {
        this.chunks.push({ id: `${doc.id}#${i}`, source: doc.title, text });
      });
    }
    for (const chunk of this.chunks) {
      const tf = new Map<string, number>();
      const tokens = tokenize(`${chunk.source} ${chunk.text}`);
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.docFreq.set(t, (this.docFreq.get(t) ?? 0) + 1);
      this.termFreqs.push(tf);
      this.lengths.push(tokens.length);
    }
    this.avgLen = this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, this.lengths.length);
  }

  get size(): number {
    return this.chunks.length;
  }

  search(query: string, k = 3, minScore = 0.5): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0) return [];
    const n = this.chunks.length;
    const k1 = 1.4;
    const b = 0.75;
    const scored: SearchHit[] = [];
    this.chunks.forEach((chunk, i) => {
      const tf = this.termFreqs[i]!;
      let score = 0;
      for (const term of terms) {
        const f = tf.get(term);
        if (!f) continue;
        const df = this.docFreq.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * this.lengths[i]!) / this.avgLen));
      }
      if (score >= minScore) scored.push({ ...chunk, score });
    });
    return scored.sort((a, b2) => b2.score - a.score).slice(0, k);
  }
}
