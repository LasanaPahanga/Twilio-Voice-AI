import {
  TAC,
  TACConfig,
  TACServer,
  VoiceChannel,
  type ConversationId,
  type TACConfigInput,
  type VoiceTwiMLOptionsConversationRelay,
} from "twilio-agent-connect";
import { buildGreeting } from "../agent/ContextBuilder.js";
import type { VoiceSink } from "../agent/VoiceSink.js";
import { log } from "../log.js";
import { CallSession, type CallDeps } from "../session/CallSession.js";
import { TokenQueue } from "./TokenQueue.js";

/**
 * Twilio Agent Connect (TAC) wiring: the recommended way to connect the
 * character to a phone number.
 *
 * TAC owns the Twilio side: the voice webhook (POST /twiml), the
 * ConversationRelay WebSocket (/ws), signature validation, and per-call
 * prompt ordering. This module plugs the existing Character Agent into TAC's
 * callbacks:
 *
 *   onInboundCallTwiml -> personalised welcome greeting from caller memory
 *   voice onSetup      -> load caller memory, start a CallSession
 *   onMessageReady     -> run one agent turn, streaming its sentences back
 *                         through voiceChannel.sendStreamingResponse
 *   onInterrupt        -> abort the turn, trim history to what was heard
 *   onCallEnded        -> transcript, summary, caller memory
 *
 * It runs in TAC's ConversationRelay-only mode by default: no Conversation
 * Orchestrator setup is needed. The character keeps its own caller memory.
 */

export interface AgentConnectAppOptions {
  deps: CallDeps;
  /** Explicit TAC config; defaults to TACConfig.fromEnv(). */
  tacConfig?: TACConfigInput;
  port?: number;
  host?: string;
  voiceOverride?: string;
  /** Delay before ending the call, so the farewell finishes playing. */
  hangupDelayMs?: number;
}

interface CallBridge {
  session: Promise<CallSession>;
  /** Chunks for the turn in progress, if any. */
  turn: TokenQueue | null;
  conversationId?: ConversationId;
}

export async function createAgentConnectApp(opts: AgentConnectAppOptions) {
  const { deps } = opts;
  const tac = await TAC.create({
    config: opts.tacConfig ? new TACConfig(opts.tacConfig) : TACConfig.fromEnv(),
  });
  const voiceChannel = new VoiceChannel(tac, { memoryMode: "never" });
  const calls = new Map<string, CallBridge>(); // keyed by Call SID
  const hangupDelayMs = opts.hangupDelayMs ?? 2500;

  // --- Opening line, chosen per caller --------------------------------------
  voiceChannel.onInboundCallTwiml(async (req): Promise<VoiceTwiMLOptionsConversationRelay> => {
    const memory = req.from ? await deps.memoryStore.load(req.from).catch(() => null) : null;
    const returning = Boolean(memory && memory.callCount > 0);
    const voice = deps.persona.voice;
    return {
      welcomeGreeting: buildGreeting(deps.persona, returning, memory?.name),
      welcomeGreetingInterruptible: "speech",
      language: voice.language,
      ttsProvider: voice.ttsProvider,
      ...(opts.voiceOverride || voice.voice ? { voice: opts.voiceOverride || voice.voice } : {}),
      interruptible: "speech",
      interruptSensitivity: "medium",
      elevenlabsTextNormalization: "on",
      hints: "Opal,Halloway,Bellweather,Marrow,Clara,Juniper,switchboard",
    };
  });

  // --- Call setup: load memory and start the session -------------------------
  // "setup" is free for apps: TAC itself only listens to prompt/interrupt.
  voiceChannel.on("setup", ({ callSid, from }: { callSid: string; from: string }) => {
    const bridge: CallBridge = { session: null as unknown as Promise<CallSession>, turn: null };
    bridge.session = CallSession.start(callSid, from, deps, sinkFor(callSid, bridge));
    bridge.session.catch((err) => log.error("agent connect: session start failed", { callSid, error: String(err) }));
    calls.set(callSid, bridge);
  });

  /** Routes the agent's speech into TAC: the open turn stream, or a one-off response. */
  function sinkFor(callSid: string, bridge: CallBridge): VoiceSink {
    return {
      sendText: (text, last) => {
        if (bridge.turn && !bridge.turn.isClosed) {
          bridge.turn.push(text);
          if (last) bridge.turn.close();
          return;
        }
        // Outside a turn (e.g. a silence nudge): send a whole response.
        const trimmed = text.trim();
        if (trimmed && bridge.conversationId) {
          voiceChannel.sendResponse(bridge.conversationId, trimmed).catch((err) =>
            log.warn("agent connect: sendResponse failed", { callSid, error: String(err) }),
          );
        }
      },
      endCall: (reason) => {
        setTimeout(() => {
          const ws = bridge.conversationId ? voiceChannel.getWebsocket(bridge.conversationId) : null;
          if (ws && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "end", handoffData: JSON.stringify({ reason }) }));
          } else {
            void voiceChannel.endCall(callSid);
          }
        }, hangupDelayMs).unref?.();
      },
    };
  }

  const bridgeFor = (callSid: string | undefined, conversationId: string): CallBridge | undefined =>
    calls.get(callSid ?? conversationId) ?? calls.get(conversationId);

  // --- Every caller turn -------------------------------------------------------
  tac.onMessageReady(async ({ conversationId, message, session, abortSignal }) => {
    const bridge = bridgeFor(session.callSid, conversationId);
    if (!bridge) {
      log.warn("agent connect: message for unknown call", { conversationId });
      return null;
    }
    bridge.conversationId = conversationId;
    const callSession = await bridge.session;

    const queue = new TokenQueue();
    bridge.turn = queue;
    abortSignal?.addEventListener("abort", () => queue.close(), { once: true });

    const streaming = voiceChannel
      .sendStreamingResponse(conversationId, queue, { signal: abortSignal })
      .catch((err) => log.warn("agent connect: streaming failed", { conversationId, error: String(err) }));
    try {
      await callSession.onCallerText(message);
    } finally {
      queue.close();
      if (bridge.turn === queue) bridge.turn = null;
    }
    await streaming;
    return null; // already sent
  });

  // --- Barge-in ----------------------------------------------------------------
  tac.onInterrupt(({ conversationId, utteranceUntilInterrupt, session }) => {
    const bridge = bridgeFor(session.callSid, conversationId);
    void bridge?.session.then((s) => s.onInterrupt(utteranceUntilInterrupt ?? ""));
  });

  voiceChannel.onDtmf(({ callSid, conversationId, digit }) => {
    const bridge = bridgeFor(callSid, conversationId ?? "");
    void bridge?.session.then((s) => s.onDtmf(digit));
  });

  // --- Hang-up -----------------------------------------------------------------
  voiceChannel.onCallEnded(async (session) => {
    const key = session.callSid ?? session.conversationId;
    const bridge = calls.get(key);
    if (!bridge) return;
    calls.delete(key);
    bridge.turn?.close();
    const s = await bridge.session.catch(() => null);
    await s?.end("hangup");
  });

  const server = new TACServer(tac, { voiceChannel, port: opts.port ?? 8080, host: opts.host ?? "0.0.0.0" });
  server.fastify.get("/health", async () => ({
    ok: true,
    persona: deps.persona.id,
    transport: "twilio-agent-connect",
    liveCalls: calls.size,
  }));

  return {
    tac,
    voiceChannel,
    server,
    calls,
    async stop() {
      await Promise.all(
        [...calls.values()].map(async (b) => (await b.session.catch(() => null))?.end("server shutdown")),
      );
      calls.clear();
      await server.stop();
      tac.shutdown();
    },
  };
}
