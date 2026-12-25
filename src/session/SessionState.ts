import type { MessageParam } from "../llm/LlmClient.js";
import type { CallerMemory } from "../memory/CallerMemoryStore.js";
import type { Persona } from "../persona/persona.js";

export interface TurnTiming {
  /** ms from caller text arriving to the first LLM token */
  firstTokenMs?: number;
  /** ms from caller text arriving to the first chunk sent to TTS */
  firstAudioMs?: number;
  /** ms for the whole turn */
  totalMs: number;
}

export interface TranscriptEntry {
  at: string;
  role: "caller" | "character" | "event";
  text: string;
  turn: number;
  timing?: TurnTiming;
  interrupted?: boolean;
  toolCalls?: string[];
  mood?: string;
  trust?: number;
}

/** Everything one call knows. Lives in memory for the length of the call. */
export interface SessionState {
  callSid: string;
  persona: Persona;
  memory: CallerMemory;
  isReturning: boolean;
  startedAt: number;
  greeting: string;

  /** Spoken conversation only: user text and what the character actually said. */
  history: MessageParam[];

  mood: string;
  trust: number;
  trustAtStart: number;
  goalStage: number;
  goalComplete: boolean;
  callerName?: string;
  newFacts: string[];

  abuseStrikes: number;
  turn: number;
  transcript: TranscriptEntry[];
  ended: boolean;
}
