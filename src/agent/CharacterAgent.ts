import { config } from "../config.js";
import { checkInput } from "../guards/inputGuard.js";
import { checkOutput } from "../guards/outputGuard.js";
import type { KnowledgeIndex } from "../knowledge/KnowledgeIndex.js";
import type { FinalMessage, LlmClient, MessageParam, TurnStream } from "../llm/LlmClient.js";
import { log } from "../log.js";
import type { SessionState, TurnTiming } from "../session/SessionState.js";
import { SentenceStreamer } from "../streaming/SentenceStreamer.js";
import { buildCallStateNote, buildSystemPrompt } from "./ContextBuilder.js";
import type { StateUpdater } from "./StateUpdater.js";
import { EndCallInput, runLookup, TOOL_DEFS } from "./tools.js";
import type { VoiceSink } from "./VoiceSink.js";

/**
 * Character Agent: runs one conversation turn at a time.
 *
 * Per turn: input guard -> context builder -> streamed LLM reply -> (optional
 * tool, at most N per turn) -> output guard per sentence -> sentence streamer
 * -> voice sink. Afterwards the spoken text is committed to history and a
 * background state update is queued.
 *
 * Interruptions: if the caller barges in, the active stream is aborted, and the
 * stored reply is trimmed to what the caller actually heard, so the character
 * never "remembers" saying words that were cut off.
 */

interface ActiveTurn {
  id: number;
  abort: () => void;
  aborted: boolean;
  done: Promise<void>;
  spoken: string[];
}

export class CharacterAgent {
  private active: ActiveTurn | null = null;
  private turnCounter = 0;
  private readonly system;

  constructor(
    private readonly state: SessionState,
    private readonly llm: LlmClient,
    private readonly index: KnowledgeIndex,
    private readonly sink: VoiceSink,
    private readonly stateUpdater: StateUpdater,
  ) {
    this.system = buildSystemPrompt(state.persona);
  }

  get busy(): boolean {
    return this.active !== null;
  }

  /** Handle one finished caller utterance. Supersedes any reply in progress. */
  async handleCallerText(raw: string): Promise<void> {
    if (this.state.ended) return;
    if (this.active) {
      this.cancelActive();
      await this.active?.done.catch(() => undefined);
    }

    const turn: ActiveTurn = {
      id: ++this.turnCounter,
      abort: () => undefined,
      aborted: false,
      done: Promise.resolve(),
      spoken: [],
    };
    this.active = turn;
    turn.done = this.runTurn(turn, raw).finally(() => {
      if (this.active === turn) this.active = null;
    });
    return turn.done;
  }

  /**
   * The caller spoke over the character. `heard` is the text that was played
   * before the interruption (ConversationRelay's utteranceUntilInterrupt).
   */
  handleInterrupt(heard: string): void {
    const turn = this.active;
    if (turn) {
      turn.aborted = true;
      turn.abort();
      turn.spoken = heard.trim() ? [heard.trim()] : [];
      return;
    }
    // Reply already fully generated but still playing: trim stored history.
    const last = this.state.history[this.state.history.length - 1];
    if (last?.role === "assistant" && typeof last.content === "string") {
      const trimmed = heard.trim();
      if (trimmed) {
        last.content = `${trimmed}...`;
      } else {
        this.state.history.pop();
      }
    }
    this.record("event", `caller interrupted; heard: "${heard.trim()}"`);
  }

  /** Stop whatever is in flight (call ending). */
  cancelActive(): void {
    if (!this.active) return;
    this.active.aborted = true;
    this.active.abort();
  }

  // ---------------------------------------------------------------------------

  private async runTurn(turn: ActiveTurn, raw: string): Promise<void> {
    const state = this.state;
    const t0 = Date.now();
    const timing: TurnTiming = { totalMs: 0 };
    state.turn += 1;

    const verdict = checkInput(raw, config.maxCallerTextChars);
    if (verdict.kind === "empty") return;
    this.record("caller", verdict.text);

    // Guarded inputs get a hand-written line: no model call, no latency.
    if (verdict.kind === "injection") {
      this.speakFixed(turn, state.persona.deflections.injection);
      this.commit(verdict.text, turn, timing, t0, []);
      return;
    }
    if (verdict.kind === "abuse") {
      state.abuseStrikes += 1;
      if (state.abuseStrikes >= config.abuseStrikesBeforeHangup) {
        this.speakFixed(turn, state.persona.deflections.abuseHangup);
        this.commit(verdict.text, turn, timing, t0, []);
        this.sink.endCall("abuse");
        return;
      }
      this.speakFixed(turn, state.persona.deflections.abuse);
      this.commit(verdict.text, turn, timing, t0, []);
      return;
    }

    const callerText = verdict.text;
    const note = buildCallStateNote(state, this.index, { callerText, suspicious: verdict.suspicious });
    const messages: MessageParam[] = [
      ...state.history,
      { role: "user", content: callerText },
      { role: "system", content: note },
    ];

    const streamer = new SentenceStreamer();
    const toolCalls: string[] = [];
    let sentences = 0;
    let stopSpeaking = false;
    let endCallFarewell: string | null = null;

    const speak = (chunk: string) => {
      if (stopSpeaking || turn.aborted) return;
      const out = checkOutput(chunk);
      if (out.kind === "skip") return;
      if (out.kind === "break_character") {
        log.warn("output guard: character break", { callSid: state.callSid, chunk });
        this.emit(turn, state.persona.deflections.error, timing, t0);
        stopSpeaking = true;
        return;
      }
      this.emit(turn, out.text, timing, t0);
      sentences += 1;
      if (sentences >= config.maxSentencesPerTurn) stopSpeaking = true;
    };

    try {
      for (let round = 0; round <= config.maxToolCallsPerTurn; round++) {
        const stream: TurnStream = this.llm.streamTurn({
          system: this.system,
          messages,
          tools: TOOL_DEFS,
        });
        turn.abort = () => stream.abort();
        if (turn.aborted) {
          stream.abort();
          break;
        }

        for await (const ev of stream.events) {
          if (turn.aborted) break;
          if (ev.type === "text") {
            timing.firstTokenMs ??= Date.now() - t0;
            for (const chunk of streamer.push(ev.text)) speak(chunk);
            if (stopSpeaking) {
              stream.abort();
              break;
            }
          } else if (ev.type === "tool_start" && ev.name === "lookup_ledger" && turn.spoken.length === 0) {
            // Cover the lookup round trip with an in-character filler.
            this.emit(turn, pick(state.persona.fillers), timing, t0);
          }
        }
        if (turn.aborted) break;

        let final: FinalMessage;
        try {
          final = await stream.final();
        } catch (err) {
          if (stopSpeaking) break; // we aborted on purpose
          throw err;
        }
        const rest = streamer.flush();
        if (rest) speak(rest);

        if (final.stop_reason === "refusal") {
          log.warn("model refusal", { callSid: state.callSid });
          if (turn.spoken.length === 0) this.emit(turn, state.persona.deflections.error, timing, t0);
          break;
        }

        const toolUses = final.content.filter((b) => b.type === "tool_use");
        if (toolUses.length === 0 || stopSpeaking) break;

        const endCall = toolUses.find((b) => b.name === "end_call");
        if (endCall) {
          const parsed = EndCallInput.safeParse(endCall.input);
          endCallFarewell = parsed.success ? parsed.data.farewell : state.persona.farewell;
          toolCalls.push("end_call");
          break;
        }

        // lookup_ledger (possibly several in parallel): answer every call.
        messages.push({ role: "assistant", content: final.content });
        const results = toolUses.map((tu) => {
          toolCalls.push(tu.name);
          const overLimit = toolCalls.length > config.maxToolCallsPerTurn;
          const r =
            tu.name === "lookup_ledger" && !overLimit
              ? runLookup(this.index, tu.input)
              : { content: "No more lookups this turn. Answer the caller now from what you know.", isError: true };
          return {
            type: "tool_result" as const,
            tool_use_id: tu.id,
            content: r.content,
            is_error: r.isError,
          };
        });
        messages.push({ role: "user", content: results });
      }
    } catch (err) {
      if (!turn.aborted) {
        log.error("turn failed", { callSid: state.callSid, error: String(err) });
        if (turn.spoken.length === 0) this.emit(turn, state.persona.deflections.error, timing, t0);
      }
    }

    if (endCallFarewell !== null && !turn.aborted) {
      const out = checkOutput(endCallFarewell);
      this.emit(turn, out.kind === "speak" ? out.text : state.persona.farewell, timing, t0);
    }

    if (!turn.aborted) this.sink.sendText("", true);
    this.commit(callerText, turn, timing, t0, toolCalls);

    if (endCallFarewell !== null && !turn.aborted) {
      this.sink.endCall("goodbye");
    }
  }

  private emit(turn: ActiveTurn, text: string, timing: TurnTiming, t0: number): void {
    if (turn.aborted) return;
    timing.firstAudioMs ??= Date.now() - t0;
    turn.spoken.push(text);
    this.sink.sendText(`${text} `, false);
  }

  private speakFixed(turn: ActiveTurn, text: string): void {
    this.emit(turn, text, { totalMs: 0 }, Date.now());
    this.sink.sendText("", true);
  }

  private commit(callerText: string, turn: ActiveTurn, timing: TurnTiming, t0: number, toolCalls: string[]): void {
    const state = this.state;
    timing.totalMs = Date.now() - t0;
    const reply = turn.spoken.join(" ").trim();
    state.history.push({ role: "user", content: callerText });
    if (reply) {
      state.history.push({ role: "assistant", content: turn.aborted ? `${reply}...` : reply });
    }
    state.transcript.push({
      at: new Date().toISOString(),
      role: "character",
      text: reply,
      turn: state.turn,
      timing,
      interrupted: turn.aborted || undefined,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      mood: state.mood,
      trust: state.trust,
    });
    log.info("turn", {
      callSid: state.callSid,
      turn: state.turn,
      firstTokenMs: timing.firstTokenMs,
      firstAudioMs: timing.firstAudioMs,
      totalMs: timing.totalMs,
      interrupted: turn.aborted,
      toolCalls,
    });
    if (reply) this.stateUpdater.enqueue(state, callerText, reply);
  }

  private record(role: "caller" | "event", text: string): void {
    this.state.transcript.push({ at: new Date().toISOString(), role, text, turn: this.state.turn });
  }
}

function pick<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)]!;
}
