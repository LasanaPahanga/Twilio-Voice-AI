import http from "node:http";
import express from "express";
import twilio from "twilio";
import { WebSocketServer } from "ws";
import { buildGreeting } from "./agent/ContextBuilder.js";
import { config } from "./config.js";
import { type CallGuard, guardTwiml } from "./guard/CallGuard.js";
import { type BrowserCalling, clientIp, type WebResponse } from "./web/browserCalling.js";
import { log } from "./log.js";
import { handleRelayConnection } from "./relay/ConversationRelayConnection.js";
import type { CallDeps } from "./session/CallSession.js";
import { SessionManager } from "./session/SessionManager.js";
import { hangupTwiml, relayTwiml, sayTwiml } from "./twiml.js";

export interface ServerOptions {
  deps: CallDeps;
  publicHost: string;
  authToken: string;
  validateSignature: boolean;
  voiceOverride?: string;
  guard?: CallGuard;
  browser?: BrowserCalling;
}

/**
 * HTTP + WebSocket server.
 *  POST /voice       Twilio voice webhook -> TwiML with <ConversationRelay>
 *  WS   /relay       ConversationRelay text stream
 *  POST /call-ended  <Connect action> callback after the relay session ends
 *  GET  /health
 */
export function createServer(opts: ServerOptions) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  const sessions = new SessionManager();

  const httpsUrl = (path: string) => `https://${opts.publicHost}${path}`;

  const verifyHttp: express.RequestHandler = (req, res, next) => {
    if (!opts.validateSignature) return next();
    const signature = req.header("X-Twilio-Signature") ?? "";
    const ok = twilio.validateRequest(opts.authToken, signature, httpsUrl(req.originalUrl), req.body ?? {});
    if (!ok) {
      log.warn("rejected request with bad Twilio signature", { path: req.path });
      res.status(403).send("Forbidden");
      return;
    }
    next();
  };

  app.get("/health", (_req, res) => {
    res.json({ ok: true, persona: opts.deps.persona.id, transport: "relay", liveCalls: sessions.size, browserCalling: opts.browser?.enabled ?? false });
  });

  if (opts.browser) {
    const browser = opts.browser;
    const send = (res: express.Response, r: WebResponse) => {
      res.status(r.status).type(r.contentType);
      if (r.headers) res.set(r.headers);
      res.send(r.body);
    };
    app.get("/", (_req, res) => send(res, browser.page()));
    app.get("/voice-sdk.js", (_req, res) => send(res, browser.sdk()));
    app.post("/token", express.json({ limit: "2kb" }), (req, res) =>
      send(res, browser.token(req.body, clientIp(req.headers, req.socket.remoteAddress))),
    );
  }

  app.post("/voice", verifyHttp, async (req, res) => {
    const from = String(req.body?.From ?? "");
    const verdict = opts.guard?.check(from);
    if (verdict && !verdict.ok) {
      log.warn("call turned away", { reason: verdict.reason });
      const offShift = opts.deps.persona.deflections.offShift ?? "The exchange is closed. Please call again tomorrow.";
      res.type("text/xml").send(guardTwiml(verdict, offShift));
      return;
    }
    try {
      const memory = from ? await opts.deps.memoryStore.load(from) : null;
      const returning = Boolean(memory && memory.callCount > 0);
      const greeting = buildGreeting(opts.deps.persona, returning, memory?.name);
      res.type("text/xml").send(
        relayTwiml({
          wsUrl: `wss://${opts.publicHost}/relay`,
          actionUrl: httpsUrl("/call-ended"),
          greeting,
          persona: opts.deps.persona,
          voiceOverride: opts.voiceOverride,
        }),
      );
    } catch (err) {
      log.error("voice webhook failed", { error: String(err) });
      res.type("text/xml").send(sayTwiml("Sorry, the exchange is having trouble right now. Please try again later."));
    }
  });

  app.post("/call-ended", verifyHttp, (req, res) => {
    log.info("relay session ended", { callSid: req.body?.CallSid, status: req.body?.SessionStatus });
    res.type("text/xml").send(hangupTwiml());
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/relay") {
      socket.destroy();
      return;
    }
    if (opts.validateSignature) {
      const signature = String(req.headers["x-twilio-signature"] ?? "");
      const wsUrl = `wss://${opts.publicHost}${req.url}`;
      if (!twilio.validateRequest(opts.authToken, signature, wsUrl, {})) {
        log.warn("rejected websocket with bad Twilio signature");
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleRelayConnection(ws, opts.deps, sessions, opts.guard));
  });

  return { app, server, sessions };
}

export function assertProductionConfig(): void {
  if (!config.publicHost) throw new Error("PUBLIC_HOST is required (your public https host, e.g. an ngrok domain)");
  if (config.validateTwilioSignature && !config.twilioAuthToken) {
    throw new Error("TWILIO_AUTH_TOKEN is required when VALIDATE_TWILIO_SIGNATURE=true");
  }
}
