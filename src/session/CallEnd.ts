import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { LlmClient } from "../llm/LlmClient.js";
import { log } from "../log.js";
import type { CallerMemoryStore } from "../memory/CallerMemoryStore.js";
import type { SessionState } from "./SessionState.js";

/**
 * Call end: transcript log -> call summariser -> caller memory.
 * Runs after hang-up, so none of it affects the caller.
 */

export async function writeTranscript(dataDir: string, state: SessionState): Promise<string> {
  const dir = path.join(dataDir, "transcripts");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${new Date(state.startedAt).toISOString().replace(/[:.]/g, "-")}_${state.callSid}.json`);
  const timings = state.transcript
    .filter((e) => e.role === "character" && e.timing?.firstAudioMs !== undefined)
    .map((e) => e.timing!.firstAudioMs!);
  const body = {
    callSid: state.callSid,
    persona: state.persona.id,
    callerKey: state.memory.callerKey,
    startedAt: new Date(state.startedAt).toISOString(),
    durationSec: Math.round((Date.now() - state.startedAt) / 1000),
    returning: state.isReturning,
    final: { mood: state.mood, trust: state.trust, goalStage: state.goalStage, goalComplete: state.goalComplete },
    speed: {
      turns: timings.length,
      medianFirstAudioMs: median(timings),
      p90FirstAudioMs: percentile(timings, 0.9),
    },
    transcript: state.transcript,
  };
  await fs.writeFile(file, JSON.stringify(body, null, 2), "utf8");
  return file;
}

const SummarySchema = z.object({
  summary: z.string().describe("One or two sentences, written as the character's private memory of this call"),
  caller_name: z.string().nullable(),
  facts: z.array(z.string()).describe("Up to 4 short facts about the caller worth remembering next time"),
});

export async function summariseCall(llm: LlmClient, state: SessionState) {
  const lines = state.transcript
    .filter((e) => e.role !== "event" && e.text)
    .map((e) => `${e.role === "caller" ? "Caller" : state.persona.name}: ${e.text}`);
  if (lines.length === 0) return null;
  return llm.extract({
    system: `You write ${state.persona.name}'s private notes after a phone call, so she remembers the caller next time.`,
    prompt: lines.join("\n").slice(-12000),
    schema: SummarySchema,
    maxTokens: 2048,
  });
}

export async function saveCallerMemory(
  store: CallerMemoryStore,
  llm: LlmClient,
  state: SessionState,
): Promise<void> {
  const callerTurns = state.transcript.filter((e) => e.role === "caller").length;
  const summary = callerTurns > 0 ? await summariseCall(llm, state) : null;
  const memory = state.memory;
  const updated = {
    ...memory,
    name: state.callerName ?? summary?.caller_name ?? memory.name,
    facts: [...memory.facts, ...state.newFacts, ...(summary?.facts ?? [])],
    callCount: memory.callCount + 1,
    lastCallAt: new Date().toISOString(),
    summaries: summary ? [...memory.summaries, summary.summary] : memory.summaries,
    trust: state.trust,
    goalStage: state.goalStage,
    goalComplete: state.goalComplete,
  };
  await store.save(updated);
  log.info("caller memory saved", { callSid: state.callSid, callCount: updated.callCount, trust: updated.trust });
}

function median(xs: number[]): number | null {
  return percentile(xs, 0.5);
}

function percentile(xs: number[], p: number): number | null {
  if (xs.length === 0) return null;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}
