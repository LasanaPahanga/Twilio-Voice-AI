import {
  TAC,
  TACConfig,
  TACServer,
  VoiceChannel,
  type ConversationId,
  type TACConfigInput,
  type VoiceTwiMLOptionsConversationRelay,
} from "twilio-agent-connect";
import type { WebSocket } from "ws";
import { buildGreeting } from "../agent/ContextBuilder.js";
import type { VoiceSink } from "../agent/VoiceSink.js";
import { type CallGuard, guardTwiml } from "../guard/CallGuard.js";
import type { BrowserCalling, WebResponse } from "../web/browserCalling.js";
import { clientIp } from "../web/browserCalling.js";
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
  /** Budget protection: call limits checked before a call is answered. */
  guard?: CallGuard;
  /** Serves the "Call Opal" browser page, SDK bundle and tokens. */
  browser?: BrowserCalling;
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
    if (calls.has(callSid)) return;
    opts.guard?.callStarted(callSid, from);
    const bridge: CallBridge = { session: null as unknown as Promise<CallSession>, turn: null };
    bridge.session = CallSession.start(callSid, from, deps, sinkFor(callSid, bridge));
    bridge.session.catch((err) => log.error("agent connect: session start failed", { callSid, error: String(err) }));
    calls.set(callSid, bridge);
  });

  /** Idempotent end of a call: from onCallEnded, or the socket closing. */
  async function finishCall(callSid: string, reason: string): Promise<void> {
    opts.guard?.callEnded(callSid);
    const bridge = calls.get(callSid);
    if (!bridge) return;
    calls.delete(callSid);
    bridge.turn?.close();
    const s = await bridge.session.catch(() => null);
    await s?.end(reason);
  }

  // TAC fires onCallEnded only for calls that reached a first prompt. Watch
  // the socket too, so a caller who hangs up without speaking is still
  // cleaned up (and no longer counted as a live call).
  const handleSocket = voiceChannel.handleWebSocketConnection.bind(voiceChannel);
  voiceChannel.handleWebSocketConnection = (ws: WebSocket) => {
    let callSid: string | undefined;
    ws.on("message", (data) => {
      if (callSid) return;
      try {
        const msg = JSON.parse(data.toString()) as { type?: string; callSid?: string };
        if (msg.type === "setup" && typeof msg.callSid === "string") callSid = msg.callSid;
      } catch {
        /* TAC logs malformed messages */
      }
    });
    ws.on("close", () => {
      // Give TAC's own onCallEnded the first chance, with its live session.
      if (callSid) setTimeout(() => void finishCall(callSid!, "hangup"), 1500).unref?.();
    });
    handleSocket(ws);
  };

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
    await finishCall(session.callSid ?? session.conversationId, "hangup");
  });

  const server = new TACServer(tac, { voiceChannel, port: opts.port ?? 8080, host: opts.host ?? "0.0.0.0" });

  // --- Budget protection: runs before TAC's /twiml handler answers the call ---
  if (opts.guard) {
    const guard = opts.guard;
    server.fastify.addHook("preHandler", async (request, reply) => {
      if (request.method !== "POST" || request.url.split("?")[0] !== "/twiml") return;
      const from = String((request.body as Record<string, unknown> | undefined)?.From ?? "");
      const verdict = guard.check(from);
      if (verdict.ok) return;
      log.warn("call turned away", { reason: verdict.reason });
      const offShift = deps.persona.deflections.offShift ?? "The exchange is closed. Please call again tomorrow.";
      return reply.type("text/xml").send(guardTwiml(verdict, offShift));
    });
  }

  // --- Browser calling page ----------------------------------------------------
  if (opts.browser) {
    const browser = opts.browser;
    const send = (reply: { code(n: number): unknown; type(t: string): unknown; headers(h: Record<string, string>): unknown; send(b: unknown): unknown }, r: WebResponse) => {
      reply.code(r.status);
      reply.type(r.contentType);
      if (r.headers) reply.headers(r.headers);
      return reply.send(r.body);
    };
    server.fastify.get("/", async (_req, reply) => send(reply, browser.page()));
    server.fastify.get("/voice-sdk.js", async (_req, reply) => send(reply, browser.sdk()));
    server.fastify.post("/token", async (req, reply) =>
      send(reply, browser.token(req.body, clientIp(req.headers, req.ip))),
    );
  }
  server.fastify.get("/health", async () => ({
    ok: true,
    persona: deps.persona.id,
    transport: "twilio-agent-connect",
    liveCalls: calls.size,
    browserCalling: opts.browser?.enabled ?? false,
  }));

  return {
    tac,
    voiceChannel,
    server,
    calls,
    async stop() {
      await Promise.all([...calls.keys()].map((sid) => finishCall(sid, "server shutdown")));
      await server.stop();
      tac.shutdown();
    },
  };
}
