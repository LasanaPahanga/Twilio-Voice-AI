import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import type { Effort } from "../config.js";
import { log } from "../log.js";
import type { LlmClient, TurnEvent, TurnRequest, TurnStream } from "./LlmClient.js";

/**
 * Claude implementation of the LLM interface.
 *
 * - Streams every voice turn so the first sentence can be spoken while the
 *   rest is still being generated.
 * - Uses a low effort level by default: short spoken replies don't benefit
 *   from deep reasoning, and lower effort means a faster first token.
 * - Opts into server-side refusal fallbacks, so a safety decline on one model
 *   is retried on another inside the same call instead of leaving dead air.
 */

const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export interface ClaudeLlmOptions {
  model: string;
  effort: Effort;
  fastMode: boolean;
  client?: Anthropic;
}

export class ClaudeLlm implements LlmClient {
  private readonly client: Anthropic;

  constructor(private readonly opts: ClaudeLlmOptions) {
    // Zero-arg client: ANTHROPIC_API_KEY or an `ant auth login` profile.
    this.client = opts.client ?? new Anthropic({ maxRetries: 1, timeout: 30_000 });
  }

  streamTurn(req: TurnRequest): TurnStream {
    const stream = this.client.beta.messages.stream({
      model: this.opts.model,
      // Thinking tokens count toward max_tokens; spoken replies stay short
      // because of the prompt and the output guard, not this cap.
      max_tokens: 4096,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      output_config: { effort: this.opts.effort },
      ...(this.opts.fastMode ? { speed: "fast" as const } : {}),
      system: req.system,
      tools: req.tools,
      messages: req.messages,
    });

    async function* events(): AsyncGenerator<TurnEvent> {
      for await (const event of stream) {
        if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          yield { type: "tool_start", name: event.content_block.name };
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text", text: event.delta.text };
        }
      }
    }

    return {
      events: events(),
      final: () => stream.finalMessage(),
      abort: () => stream.abort(),
    };
  }

  async extract<T extends z.ZodType>(args: {
    system: string;
    prompt: string;
    schema: T;
    maxTokens?: number;
  }): Promise<z.infer<T> | null> {
    try {
      const response = await this.client.beta.messages.parse({
        model: this.opts.model,
        max_tokens: args.maxTokens ?? 4096,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        output_config: { effort: "low", format: zodOutputFormat(args.schema) },
        system: args.system,
        messages: [{ role: "user", content: args.prompt }],
      });
      if (response.stop_reason === "refusal") return null;
      return (response.parsed_output as z.infer<T> | null) ?? null;
    } catch (err) {
      if (err instanceof Anthropic.RateLimitError) {
        log.warn("extract rate limited", { status: err.status });
      } else if (err instanceof Anthropic.APIError) {
        log.warn("extract API error", { status: err.status, message: err.message });
      } else {
        log.warn("extract failed", { error: String(err) });
      }
      return null;
    }
  }
}
