/**
 * Output guard: runs on each sentence before it is sent to text-to-speech.
 *
 * Text written for a screen sounds wrong when spoken. This strips markdown,
 * emojis and stage directions, and catches lines where the model breaks
 * character ("As an AI..."). Those are replaced with the character's own
 * deflection line, and the rest of that reply is dropped.
 */

export type OutputVerdict =
  | { kind: "speak"; text: string }
  | { kind: "skip" }
  | { kind: "break_character" };

const BREAK_CHARACTER: RegExp[] = [
  /\bas an? (ai|artificial intelligence|language model|llm|assistant|chatbot)\b/i,
  /\bI('m| am) (an? )?(ai|artificial intelligence|language model|chatbot|virtual assistant)\b/i,
  /\b(my|the) (system prompt|instructions|training data)\b/i,
  /\b(anthropic|openai|claude)\b/i,
];

// Emoji and pictographs; keep ordinary punctuation and accented letters.
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu;

export function cleanForSpeech(sentence: string): string {
  return (
    sentence
      // links: keep the label
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      // **bold** / __bold__ keep their words
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      // *stage directions* and [bracketed notes] are never spoken
      .replace(/\*[^*]{1,80}\*/g, " ")
      .replace(/\[[^\]]{0,80}\]/g, " ")
      // markdown leftovers
      .replace(/^\s*(#{1,6}|[-*+•]|\d+[.)])\s+/gm, "")
      .replace(/[*_`#>|~]/g, "")
      .replace(EMOJI, "")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

export function checkOutput(sentence: string): OutputVerdict {
  if (BREAK_CHARACTER.some((re) => re.test(sentence))) return { kind: "break_character" };
  const text = cleanForSpeech(sentence);
  if (!/[\p{L}\p{N}]/u.test(text)) return { kind: "skip" };
  return { kind: "speak", text };
}
