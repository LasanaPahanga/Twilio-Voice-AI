import { CharacterAgent } from "../agent/CharacterAgent.js";
import { buildGreeting, seedHistory } from "../agent/ContextBuilder.js";
import { StateUpdater } from "../agent/StateUpdater.js";
import type { VoiceSink } from "../agent/VoiceSink.js";
import type { KnowledgeIndex } from "../knowledge/KnowledgeIndex.js";
import type { LlmClient } from "../llm/LlmClient.js";
import { log } from "../log.js";
import type { CallerMemory, CallerMemoryStore } from "../memory/CallerMemoryStore.js";
import type { Persona } from "../persona/persona.js";
import { saveCallerMemory, writeTranscript } from "./CallEnd.js";
import type { SessionState } from "./SessionState.js";

export interface CallDeps {
  persona: Persona;
  index: KnowledgeIndex;
  llm: LlmClient;
  memoryStore: CallerMemoryStore;
  dataDir: string;
  maxTrustGainPerCall: number;
  /** Seconds of caller silence before a nudge (0 disables). */
  silenceNudgeSec: number;
  /** Hard cap on call length in seconds (0 disables). */
  maxCallSeconds?: number;
}

/**
 * One phone call from setup to hang-up: loads caller memory, owns the session
 * state and the Character Agent, nudges on long silences, and on hang-up
 * writes the transcript and updates caller memory.
 */
export class CallSession {
  readonly state: SessionState;
  readonly agent: CharacterAgent;
  private readonly stateUpdater: StateUpdater;
  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceNudges = 0;
  private callTimer: NodeJS.Timeout | null = null;
  private endPromise: Promise<void> | null = null;

  private constructor(
    callSid: string,
    memory: CallerMemory,
    isReturning: boolean,
    private readonly deps: CallDeps,
    private readonly sink: VoiceSink,
  ) {
    const greeting = buildGreeting(deps.persona, isReturning, memory.name);
    this.state = {
      callSid,
      persona: deps.persona,
      memory,
      isReturning,
      startedAt: Date.now(),
      greeting,
      history: seedHistory(greeting),
      mood: deps.persona.initialMood,
      trust: memory.trust,
      trustAtStart: memory.trust,
      goalStage: memory.goalStage,
      goalComplete: memory.goalComplete,
      callerName: memory.name,
      newFacts: [],
      abuseStrikes: 0,
      turn: 0,
      transcript: [{ at: new Date().toISOString(), role: "character", text: greeting, turn: 0 }],
      ended: false,
    };
    this.stateUpdater = new StateUpdater(deps.llm, { maxTrustGainPerCall: deps.maxTrustGainPerCall });
    const guardedSink: VoiceSink = {
      sendText: (text, last) => {
        if (this.state.ended) return;
        sink.sendText(text, last);
        // Arm after the turn commits, so the timer sees the finished reply.
        if (last) setImmediate(() => this.armSilenceTimer());
      },
      endCall: (reason) => {
        if (this.state.ended) return;
        sink.endCall(reason);
      },
    };
    this.agent = new CharacterAgent(this.state, deps.llm, deps.index, guardedSink, this.stateUpdater);
  }

  static async start(callSid: string, from: string, deps: CallDeps, sink: VoiceSink): Promise<CallSession> {
    const existing = from ? await deps.memoryStore.load(from) : null;
    const memory = existing ?? deps.memoryStore.newMemory(from || callSid);
    const session = new CallSession(callSid, memory, Boolean(existing && existing.callCount > 0), deps, sink);
    log.info("call started", {
      callSid,
      returning: session.state.isReturning,
      trust: memory.trust,
      goalStage: memory.goalStage,
    });
    // The greeting is spoken by ConversationRelay's welcomeGreeting.
    session.armSilenceTimer();
    session.armCallTimer();
    return session;
  }

  /** Caller finished an utterance. */
  async onCallerText(text: string): Promise<void> {
    this.clearSilenceTimer();
    this.silenceNudges = 0;
    await this.agent.handleCallerText(text);
  }

  onInterrupt(heard: string): void {
    this.clearSilenceTimer();
    this.agent.handleInterrupt(heard);
  }

  onDtmf(digit: string): void {
    this.state.transcript.push({ at: new Date().toISOString(), role: "event", text: `dtmf ${digit}`, turn: this.state.turn });
  }

  /** Hang-up, socket close or error. Idempotent. */
  end(reason: string): Promise<void> {
    this.endPromise ??= this.finish(reason);
    return this.endPromise;
  }

  private async finish(reason: string): Promise<void> {
    this.clearSilenceTimer();
    if (this.callTimer) clearTimeout(this.callTimer);
    this.agent.cancelActive();
    this.state.ended = true;
    this.state.transcript.push({ at: new Date().toISOString(), role: "event", text: `call ended: ${reason}`, turn: this.state.turn });
    try {
      await this.stateUpdater.drain();
      const file = await writeTranscript(this.deps.dataDir, this.state);
      await saveCallerMemory(this.deps.memoryStore, this.deps.llm, this.state);
      log.info("call finished", { callSid: this.state.callSid, reason, transcript: file });
    } catch (err) {
      log.error("call wrap-up failed", { callSid: this.state.callSid, error: String(err) });
    }
  }

  /** Budget fuse: wrap up in character once the call hits its time limit. */
  private armCallTimer(): void {
    const limit = this.deps.maxCallSeconds ?? 0;
    if (!limit) return;
    this.callTimer = setTimeout(() => this.onTimeUp(), limit * 1000);
    this.callTimer.unref?.();
  }

  private onTimeUp(): void {
    if (this.state.ended) return;
    log.info("call time limit reached", { callSid: this.state.callSid });
    this.clearSilenceTimer();
    this.agent.cancelActive();
    const line = this.state.persona.deflections.timeUp ?? this.state.persona.farewell;
    this.state.transcript.push({ at: new Date().toISOString(), role: "event", text: "time limit reached", turn: this.state.turn });
    this.sink.sendText(`${line} `, true);
    this.sink.endCall("time limit");
  }

  private armSilenceTimer(): void {
    this.clearSilenceTimer();
    if (!this.deps.silenceNudgeSec || this.state.ended) return;
    // Give TTS time to finish speaking the last reply (~14 chars/sec).
    const lastReply = this.state.history[this.state.history.length - 1];
    const speechSec = typeof lastReply?.content === "string" ? lastReply.content.length / 14 : 3;
    const delay = (speechSec + this.deps.silenceNudgeSec) * 1000;
    this.silenceTimer = setTimeout(() => this.onSilence(), delay);
    this.silenceTimer.unref?.();
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private onSilence(): void {
    if (this.state.ended || this.agent.busy) return;
    this.silenceNudges += 1;
    if (this.silenceNudges >= 3) {
      this.sink.sendText(`${this.state.persona.farewell} `, true);
      this.sink.endCall("silence");
      return;
    }
    this.sink.sendText(`${this.state.persona.deflections.silence} `, true);
    this.armSilenceTimer();
  }
}
