import type Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";

/**
 * The narrow interface the Character Agent needs from a model provider.
 * The production implementation is ClaudeLlm; tests use a scripted fake.
 */

export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ToolDef = Anthropic.Beta.BetaTool;
export type FinalMessage = Anthropic.Beta.BetaMessage;
export type SystemBlock = Anthropic.Beta.BetaTextBlockParam;

export type TurnEvent =
  | { type: "text"; text: string }
  | { type: "tool_start"; name: string };

export interface TurnRequest {
  system: SystemBlock[];
  messages: MessageParam[];
  tools: ToolDef[];
}

export interface TurnStream {
  events: AsyncIterable<TurnEvent>;
  /** Resolves with the full message once streaming ends. */
  final(): Promise<FinalMessage>;
  /** Stop generation now (used when the caller interrupts). */
  abort(): void;
}

export interface LlmClient {
  /** Low-latency streamed reply for a conversation turn. */
  streamTurn(req: TurnRequest): TurnStream;
  /** Background JSON extraction (state updates, call summaries). */
  extract<T extends z.ZodType>(args: {
    system: string;
    prompt: string;
    schema: T;
    maxTokens?: number;
  }): Promise<z.infer<T> | null>;
}
