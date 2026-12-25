import { z } from "zod";
import type { LlmClient } from "../llm/LlmClient.js";
import { log } from "../log.js";
import { stageForTrust } from "../persona/persona.js";
import type { SessionState } from "../session/SessionState.js";

/**
 * State updater: after each turn, works out how the exchange changed the
 * character's mood, trust and goal progress.
 *
 * It runs in the background, off the caller's critical path: the reply has
 * already been spoken by the time it finishes. Updates are queued so they
 * apply in turn order. If the model call fails, state simply stays as it was.
 */

export function stateUpdateSchema(moods: string[]) {
  return z.object({
    mood: z.enum(moods as [string, ...string[]]),
    trust_delta: z.number().int().describe("-2 to +2. Positive when the caller was kind, curious, helpful or engaged with the mystery."),
    caller_name: z.string().nullable().describe("The caller's name if they said it, else null"),
    new_facts: z.array(z.string()).describe("Up to 3 short facts the caller shared about themselves worth remembering"),
    finale_delivered: z.boolean().describe("True only if the character just delivered the final stage of the goal"),
  });
}

export interface StateUpdaterOptions {
  maxTrustGainPerCall: number;
}

export class StateUpdater {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly llm: LlmClient,
    private readonly opts: StateUpdaterOptions,
  ) {}

  /** Queue an update for one finished turn. Never throws. */
  enqueue(state: SessionState, callerText: string, reply: string): void {
    this.queue = this.queue.then(() => this.update(state, callerText, reply)).catch((err) => {
      log.warn("state update failed", { callSid: state.callSid, error: String(err) });
    });
  }

  /** Resolves when every queued update has finished. */
  drain(): Promise<void> {
    return this.queue;
  }

  private async update(state: SessionState, callerText: string, reply: string): Promise<void> {
    if (state.ended && !reply) return;
    const { persona } = state;
    const stage = persona.goal.stages[state.goalStage];
    const isFinalStage = state.goalStage === persona.goal.stages.length - 1;

    const result = await this.llm.extract({
      system:
        `You track the inner state of ${persona.name}, a character in a phone-call game. ` +
        "Judge only from the exchange given. Be conservative: most turns change trust by 0 or +1.",
      prompt: [
        `Current mood: ${state.mood}. Trust: ${state.trust}/10.`,
        `Goal: ${persona.goal.summary}. Current stage: ${stage?.reveal ?? "n/a"}${isFinalStage ? " (this is the final stage)" : ""}`,
        "",
        `Caller said: "${callerText}"`,
        `${persona.name} replied: "${reply}"`,
      ].join("\n"),
      schema: stateUpdateSchema(persona.moods),
      maxTokens: 2048,
    });
    if (!result) return;

    state.mood = result.mood;
    const delta = Math.max(-2, Math.min(2, Math.round(result.trust_delta)));
    const ceiling = Math.min(10, state.trustAtStart + this.opts.maxTrustGainPerCall);
    state.trust = Math.max(0, Math.min(Math.max(ceiling, state.trust), state.trust + delta));
    state.goalStage = Math.max(state.goalStage, stageForTrust(persona, state.trust));
    if (result.finale_delivered && isFinalStage) state.goalComplete = true;
    if (result.caller_name && result.caller_name.trim().length <= 40) state.callerName = result.caller_name.trim();
    for (const fact of result.new_facts.slice(0, 3)) {
      if (fact.trim().length <= 160) state.newFacts.push(fact.trim());
    }
    log.info("state updated", {
      callSid: state.callSid,
      mood: state.mood,
      trust: state.trust,
      goalStage: state.goalStage,
      goalComplete: state.goalComplete,
    });
  }
}
