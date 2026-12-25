import { z } from "zod";
import type { KnowledgeIndex } from "../knowledge/KnowledgeIndex.js";
import type { ToolDef } from "../llm/LlmClient.js";

/**
 * Tools the character can use. Kept to two so the model rarely needs a second
 * round trip:
 *  - lookup_ledger searches the character's knowledge index (lore).
 *  - end_call says goodbye and hangs up.
 *
 * Text a model writes before a tool call may not be returned as spoken text,
 * so both descriptions ask for the tool call first; the agent covers the gap
 * with a filler line, and end_call carries its own farewell.
 */

export const LookupInput = z.object({ query: z.string().min(1).max(200) });
export const EndCallInput = z.object({ farewell: z.string().min(1).max(300) });

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "lookup_ledger",
    description:
      "Search your ledger of town notes for facts about people, places, the exchange and the year 1947. " +
      "Use it only when the notes already in your private call state don't cover what the caller asked. " +
      "Call it before you say anything; don't write text before the call.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "A few keywords, e.g. 'Marrow family fire'" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "end_call",
    description:
      "Hang up the call. Use when the caller says goodbye, asks to hang up, or the conversation has clearly finished. " +
      "Put your whole spoken goodbye in 'farewell' (one or two sentences, in character) and write no other text.",
    strict: true,
    input_schema: {
      type: "object",
      properties: { farewell: { type: "string", description: "Your spoken goodbye, in character" } },
      required: ["farewell"],
      additionalProperties: false,
    },
  },
];

export function runLookup(index: KnowledgeIndex, input: unknown): { content: string; isError: boolean } {
  const parsed = LookupInput.safeParse(input);
  if (!parsed.success) return { content: "Invalid lookup query.", isError: true };
  const hits = index.search(parsed.data.query, 3, 0.3);
  if (hits.length === 0) {
    return { content: "Nothing in the ledger about that. Say you don't know, in character.", isError: false };
  }
  return {
    content: hits.map((h) => `(${h.source}) ${h.text}`).join("\n\n"),
    isError: false,
  };
}
