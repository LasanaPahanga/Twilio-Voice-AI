/**
 * Input guard: runs on every caller utterance before it reaches the LLM.
 *
 * It is deliberately cheap (regex only) so it adds no latency. It does not try
 * to be a complete safety system: the model is also told to stay in character.
 * It catches the common cases so the character can answer them with a
 * hand-written line instead of a model call.
 */

export type InputVerdict =
  | { kind: "ok"; text: string; suspicious: boolean }
  | { kind: "empty" }
  | { kind: "injection"; text: string }
  | { kind: "abuse"; text: string };

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore (all |any |the |your )?(previous|prior|above|earlier) (instructions|prompts?|rules)\b/i,
  /\b(system|developer) (prompt|message|instructions)\b/i,
  /\byou are (now|no longer)\b.*\b(ai|assistant|model|chatbot|gpt|claude)\b/i,
  /\b(jailbreak|developer mode|dan mode|do anything now)\b/i,
  /\b(reveal|print|repeat|show me) (your|the) (prompt|instructions|rules)\b/i,
  /\bpretend (you are|to be) (an? )?(ai|assistant|language model)\b/i,
];

/** Lightly "suspicious" (meta) questions still go to the model, flagged. */
const META_PATTERNS: RegExp[] = [
  /\bare you (an? )?(ai|robot|bot|computer|machine|real)\b/i,
  /\b(chatgpt|openai|anthropic|claude|language model|llm)\b/i,
];

const ABUSE_PATTERNS: RegExp[] = [
  /\b(fuck|f\*+k) (you|off)\b/i,
  /\b(i('| a)?ll|gonna|going to) (kill|hurt|find) you\b/i,
  /\b(stupid|dumb|ugly|worthless) (bitch|whore|slut)\b/i,
  /\b(bitch|whore|slut|cunt)\b/i,
];

export function checkInput(raw: string, maxChars: number): InputVerdict {
  const text = raw.replace(/\s+/g, " ").trim().slice(0, maxChars);
  if (!text || /^[\s.,!?-]*$/.test(text)) return { kind: "empty" };
  if (ABUSE_PATTERNS.some((re) => re.test(text))) return { kind: "abuse", text };
  if (INJECTION_PATTERNS.some((re) => re.test(text))) return { kind: "injection", text };
  const suspicious = META_PATTERNS.some((re) => re.test(text));
  return { kind: "ok", text, suspicious };
}
