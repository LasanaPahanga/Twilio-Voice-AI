import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import twilio from "twilio";
import type { CallGuard } from "../guard/CallGuard.js";
import type { Persona } from "../persona/persona.js";
import { renderCallPage } from "./callPage.js";

/**
 * Browser calling with the Twilio Voice JavaScript SDK.
 *
 * The page at "/" asks POST /token for a short-lived Access Token, then the
 * browser places a WebRTC call to a TwiML App whose Voice URL points at this
 * server's voice webhook. From there the call is identical to a phone call:
 * same ConversationRelay session, same Character Agent. The caller id is
 * "client:<identity>", and the page keeps the identity in localStorage, so
 * Opal remembers browser callers too.
 *
 * Framework-neutral: both the Agent Connect (Fastify) and the raw relay
 * (Express) servers mount these handlers.
 */

export interface BrowserCallingConfig {
  accountSid: string;
  apiKey: string;
  apiSecret: string;
  twimlAppSid: string;
  phoneNumber: string;
  maxCallSeconds: number;
}

export interface WebResponse {
  status: number;
  contentType: string;
  body: string | Buffer;
  headers?: Record<string, string>;
}

const IDENTITY_RE = /^opal-[a-f0-9]{16}$/;

export function newIdentity(): string {
  return `opal-${crypto.randomBytes(8).toString("hex")}`;
}

/** Keep a well-formed identity from the browser; otherwise issue a new one. */
export function resolveIdentity(raw: unknown): string {
  return typeof raw === "string" && IDENTITY_RE.test(raw) ? raw : newIdentity();
}

/** First hop of X-Forwarded-For (ngrok and most proxies set it), else the socket address. */
export function clientIp(headers: Record<string, string | string[] | undefined>, remote?: string): string {
  const xff = headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  return first || remote || "unknown";
}

let sdkCache: Buffer | null = null;
function voiceSdkBundle(): Buffer {
  if (!sdkCache) {
    // The package exports only its Node entry; walk up from it to the package root.
    const require = createRequire(import.meta.url);
    let dir = path.dirname(require.resolve("@twilio/voice-sdk"));
    while (!fs.existsSync(path.join(dir, "dist", "twilio.min.js"))) {
      const parent = path.dirname(dir);
      if (parent === dir) throw new Error("Twilio Voice SDK browser bundle not found");
      dir = parent;
    }
    sdkCache = fs.readFileSync(path.join(dir, "dist", "twilio.min.js"));
  }
  return sdkCache;
}

export class BrowserCalling {
  constructor(
    private readonly cfg: BrowserCallingConfig,
    private readonly persona: Persona,
    private readonly guard: CallGuard,
  ) {}

  get enabled(): boolean {
    const c = this.cfg;
    return Boolean(c.accountSid && c.apiKey && c.apiSecret && c.twimlAppSid);
  }

  page(): WebResponse {
    return {
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: renderCallPage({
        persona: this.persona,
        phoneNumber: this.cfg.phoneNumber,
        browserCalling: this.enabled,
        maxCallMinutes: Math.round(this.cfg.maxCallSeconds / 60),
      }),
      headers: { "cache-control": "no-cache" },
    };
  }

  sdk(): WebResponse {
    return {
      status: 200,
      contentType: "application/javascript; charset=utf-8",
      body: voiceSdkBundle(),
      headers: { "cache-control": "public, max-age=86400" },
    };
  }

  token(body: unknown, ip: string): WebResponse {
    const json = (status: number, data: unknown): WebResponse => ({
      status,
      contentType: "application/json",
      body: JSON.stringify(data),
      headers: { "cache-control": "no-store" },
    });
    if (!this.enabled) return json(404, { error: "Browser calling is not configured on this server." });
    if (!this.guard.allowToken(ip)) {
      return json(429, { error: "Too many call attempts from your network. Please try again in an hour." });
    }
    const identity = resolveIdentity((body as { identity?: unknown } | null)?.identity);
    const verdict = this.guard.check(`client:${identity}`);
    if (!verdict.ok) {
      const msg =
        verdict.reason === "caller_limit"
          ? "Opal has gone off shift for you today. Please call again tomorrow."
          : "The exchange is busy right now. Please try again in a few minutes.";
      return json(429, { error: msg });
    }

    const { AccessToken } = twilio.jwt;
    const token = new AccessToken(this.cfg.accountSid, this.cfg.apiKey, this.cfg.apiSecret, {
      identity,
      ttl: 600,
    });
    token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: this.cfg.twimlAppSid, incomingAllow: false }));
    return json(200, { token: token.toJwt(), identity });
  }
}
