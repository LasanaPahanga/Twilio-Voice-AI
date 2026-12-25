import type { z } from "zod";
import type { VoiceSink } from "../src/agent/VoiceSink.js";
import type { FinalMessage, LlmClient, TurnEvent, TurnRequest, TurnStream } from "../src/llm/LlmClient.js";

/** One scripted model response. */
export interface ScriptedReply {
  text?: string[];
  tool?: { name: string; input: unknown };
  delayMs?: number;
  stopReason?: "end_turn" | "tool_use" | "refusal";
  throwError?: boolean;
}

/** LLM fake: replays scripted replies in order and records every request. */
export class FakeLlm implements LlmClient {
  readonly requests: TurnRequest[] = [];
  readonly extractCalls: { system: string; prompt: string }[] = [];
  extractResult: unknown = null;

  constructor(private readonly script: ScriptedReply[] = []) {}

  push(...replies: ScriptedReply[]): void {
    this.script.push(...replies);
  }

  streamTurn(req: TurnRequest): TurnStream {
    // Snapshot: the agent keeps appending to the same array.
    this.requests.push({ ...req, messages: [...req.messages] });
    const reply = this.script.shift() ?? { text: ["Well, I'll be."] };
    let aborted = false;
    let resolveFinal!: (m: FinalMessage) => void;
    let rejectFinal!: (e: unknown) => void;
    const finalPromise = new Promise<FinalMessage>((res, rej) => {
      resolveFinal = res;
      rejectFinal = rej;
    });
    finalPromise.catch(() => undefined);

    async function* events(): AsyncGenerator<TurnEvent> {
      if (reply.throwError) {
        rejectFinal(new Error("boom"));
        throw new Error("boom");
      }
      const content: unknown[] = [];
      let text = "";
      for (const chunk of reply.text ?? []) {
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
        if (aborted) {
          rejectFinal(new Error("aborted"));
          return;
        }
        text += chunk;
        yield { type: "text", text: chunk };
      }
      if (text) content.push({ type: "text", text, citations: null });
      if (reply.tool) {
        yield { type: "tool_start", name: reply.tool.name };
        content.push({ type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name: reply.tool.name, input: reply.tool.input });
      }
      resolveFinal({
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model: "fake",
        content,
        stop_reason: reply.stopReason ?? (reply.tool ? "tool_use" : "end_turn"),
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      } as unknown as FinalMessage);
    }

    return {
      events: events(),
      final: () => finalPromise,
      abort: () => {
        aborted = true;
        rejectFinal(new Error("aborted"));
      },
    };
  }

  async extract<T extends z.ZodType>(args: { system: string; prompt: string; schema: T }): Promise<z.infer<T> | null> {
    this.extractCalls.push({ system: args.system, prompt: args.prompt });
    return (this.extractResult as z.infer<T>) ?? null;
  }
}

/** Captures what would have been sent to text-to-speech. */
export class RecordingSink implements VoiceSink {
  readonly chunks: { text: string; last: boolean }[] = [];
  ended: string | null = null;

  sendText(text: string, last: boolean): void {
    this.chunks.push({ text, last });
  }

  endCall(reason: string): void {
    this.ended = reason;
  }

  get spoken(): string {
    return this.chunks.map((c) => c.text).join("").replace(/\s+/g, " ").trim();
  }
}
