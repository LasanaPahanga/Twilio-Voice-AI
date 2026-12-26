import type { WebSocket } from "ws";
import type { VoiceSink } from "../agent/VoiceSink.js";
import type { CallGuard } from "../guard/CallGuard.js";
import { log } from "../log.js";
import { CallSession, type CallDeps } from "../session/CallSession.js";
import type { SessionManager } from "../session/SessionManager.js";
import { parseInbound, type OutboundMessage } from "./protocol.js";

/**
 * Bridges one ConversationRelay WebSocket to one CallSession.
 *
 * ConversationRelay does speech-to-text, text-to-speech and turn detection;
 * this class only moves text. Prompts that arrive before setup has finished
 * loading caller memory are queued, not dropped.
 */
export function handleRelayConnection(
  ws: WebSocket,
  deps: CallDeps,
  sessions: SessionManager,
  guard?: CallGuard,
): void {
  let session: CallSession | null = null;
  let callSid: string | null = null;
  let starting: Promise<CallSession> | null = null;

  const send = (msg: OutboundMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  const sink: VoiceSink = {
    sendText: (text, last) => send({ type: "text", token: text, last, interruptible: true }),
    endCall: (reason) => {
      // Give TTS a moment to finish the farewell before ending the session.
      setTimeout(() => send({ type: "end", handoffData: JSON.stringify({ reason }) }), 2500).unref?.();
    },
  };

  const withSession = async (fn: (s: CallSession) => unknown) => {
    const s = session ?? (starting ? await starting : null);
    if (s) await fn(s);
  };

  ws.on("message", (data) => {
    const msg = parseInbound(data.toString());
    if (!msg) {
      log.warn("relay: unparseable message");
      return;
    }
    switch (msg.type) {
      case "setup":
        if (starting) break;
        callSid = msg.callSid;
        guard?.callStarted(msg.callSid, msg.from);
        starting = CallSession.start(msg.callSid, msg.from, deps, sink).then((s) => {
          session = s;
          sessions.add(msg.callSid, s);
          return s;
        });
        starting.catch((err) => {
          log.error("relay: session start failed", { error: String(err) });
          ws.close();
        });
        break;
      case "prompt":
        if (msg.last === false) break; // partial transcript; wait for the final one
        void withSession((s) => s.onCallerText(msg.voicePrompt)).catch((err) =>
          log.error("relay: prompt failed", { error: String(err) }),
        );
        break;
      case "interrupt":
        void withSession((s) => s.onInterrupt(msg.utteranceUntilInterrupt ?? ""));
        break;
      case "dtmf":
        void withSession((s) => s.onDtmf(msg.digit));
        break;
      case "error":
        log.warn("relay: error from Twilio", { description: msg.description });
        break;
      default:
        break;
    }
  });

  const close = (reason: string) => {
    if (callSid) guard?.callEnded(callSid);
    void withSession(async (s) => {
      sessions.remove(s.state.callSid);
      await s.end(reason);
    });
  };
  ws.on("close", () => close("hangup"));
  ws.on("error", (err) => {
    log.warn("relay: socket error", { error: String(err) });
    close("socket error");
  });
}
