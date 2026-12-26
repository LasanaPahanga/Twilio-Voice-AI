import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CallGuard, guardTwiml } from "../src/guard/CallGuard.js";
import { KnowledgeIndex } from "../src/knowledge/KnowledgeIndex.js";
import { CallerMemoryStore } from "../src/memory/CallerMemoryStore.js";
import { loadPersona } from "../src/persona/persona.js";
import { CallSession } from "../src/session/CallSession.js";
import { BrowserCalling, clientIp, resolveIdentity } from "../src/web/browserCalling.js";
import { renderCallPage } from "../src/web/callPage.js";
import { FakeLlm, RecordingSink } from "./fakes.js";

const persona = loadPersona("opal");
const limits = { maxCallsPerCallerPerDay: 2, maxConcurrentCalls: 2, maxCallsPerDay: 3, tokensPerIpPerHour: 2 };

describe("CallGuard", () => {
  it("limits calls per caller per day and resets the next day", () => {
    let now = Date.parse("2027-01-10T10:00:00Z");
    const g = new CallGuard(limits, () => now);
    g.callStarted("CA1", "+1555");
    g.callEnded("CA1");
    g.callStarted("CA2", "+1555");
    g.callEnded("CA2");
    expect(g.check("+1555")).toEqual({ ok: false, reason: "caller_limit" });
    expect(g.check("+1666")).toEqual({ ok: true });
    now = Date.parse("2027-01-11T00:00:01Z");
    expect(g.check("+1555")).toEqual({ ok: true });
  });

  it("caps simultaneous calls and the daily total", () => {
    const g = new CallGuard(limits);
    g.callStarted("CA1", "a");
    g.callStarted("CA2", "b");
    expect(g.check("c")).toEqual({ ok: false, reason: "busy" });
    g.callEnded("CA1");
    expect(g.check("c")).toEqual({ ok: true });
    g.callStarted("CA3", "c");
    g.callEnded("CA2");
    g.callEnded("CA3");
    expect(g.check("d")).toEqual({ ok: false, reason: "daily_cap" });
  });

  it("counts a Call SID once even if setup repeats", () => {
    const g = new CallGuard(limits);
    g.callStarted("CA1", "a");
    g.callStarted("CA1", "a");
    expect(g.activeCalls).toBe(1);
    g.callEnded("CA1");
    expect(g.check("a")).toEqual({ ok: true });
  });

  it("rate-limits token requests per IP over a sliding hour", () => {
    let now = 0;
    const g = new CallGuard(limits, () => now);
    expect(g.allowToken("1.2.3.4")).toBe(true);
    expect(g.allowToken("1.2.3.4")).toBe(true);
    expect(g.allowToken("1.2.3.4")).toBe(false);
    expect(g.allowToken("5.6.7.8")).toBe(true);
    now = 3_600_001;
    expect(g.allowToken("1.2.3.4")).toBe(true);
  });

  it("speaks an off-shift line for caller limits and rejects (free) when busy", () => {
    expect(guardTwiml({ ok: false, reason: "caller_limit" }, "Opal's <gone> home")).toContain("<Say>Opal&apos;s &lt;gone&gt; home</Say>");
    expect(guardTwiml({ ok: false, reason: "busy" }, "x")).toContain('<Reject reason="busy"/>');
  });
});

describe("maximum call length", () => {
  it("wraps up in character and hangs up at the limit", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "opal-limit-"));
    const sink = new RecordingSink();
    await CallSession.start(
      "CA_limit",
      "+15550100",
      {
        persona,
        index: new KnowledgeIndex(persona.lore),
        llm: new FakeLlm(),
        memoryStore: new CallerMemoryStore(dataDir, "t"),
        dataDir,
        maxTrustGainPerCall: 5,
        silenceNudgeSec: 0,
        maxCallSeconds: 0.05,
      },
      sink,
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(sink.spoken).toBe(persona.deflections.timeUp);
    expect(sink.ended).toBe("time limit");
  });
});

describe("browser calling", () => {
  const cfg = {
    accountSid: "AC00000000000000000000000000000000",
    apiKey: "SK00000000000000000000000000000000",
    apiSecret: "secret",
    twimlAppSid: "AP00000000000000000000000000000000",
    phoneNumber: "+15550101",
    maxCallSeconds: 600,
  };

  it("issues a voice token for the TwiML App and keeps a valid identity", () => {
    const b = new BrowserCalling(cfg, persona, new CallGuard({ ...limits, tokensPerIpPerHour: 10 }));
    const r = b.token({ identity: "opal-0123456789abcdef" }, "1.1.1.1");
    expect(r.status).toBe(200);
    const { token, identity } = JSON.parse(String(r.body));
    expect(identity).toBe("opal-0123456789abcdef");
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(payload.grants.identity).toBe("opal-0123456789abcdef");
    expect(payload.grants.voice.outgoing.application_sid).toBe(cfg.twimlAppSid);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
  });

  it("replaces malformed identities", () => {
    expect(resolveIdentity("../etc/passwd")).toMatch(/^opal-[a-f0-9]{16}$/);
    expect(resolveIdentity(undefined)).toMatch(/^opal-[a-f0-9]{16}$/);
  });

  it("refuses tokens when rate limited or when the caller is over the daily limit", () => {
    const guard = new CallGuard({ ...limits, tokensPerIpPerHour: 1 });
    const b = new BrowserCalling(cfg, persona, guard);
    expect(b.token({}, "9.9.9.9").status).toBe(200);
    expect(b.token({}, "9.9.9.9").status).toBe(429);

    const g2 = new CallGuard({ ...limits, maxCallsPerCallerPerDay: 1, tokensPerIpPerHour: 10 });
    g2.callStarted("CA1", "client:opal-0123456789abcdef");
    g2.callEnded("CA1");
    const r = new BrowserCalling(cfg, persona, g2).token({ identity: "opal-0123456789abcdef" }, "8.8.8.8");
    expect(r.status).toBe(429);
    expect(String(r.body)).toMatch(/off shift/);
  });

  it("is disabled without a TwiML App", () => {
    const b = new BrowserCalling({ ...cfg, twimlAppSid: "" }, persona, new CallGuard(limits));
    expect(b.enabled).toBe(false);
    expect(b.token({}, "1.1.1.1").status).toBe(404);
    expect(String(b.page().body)).toContain("disabled");
  });

  it("serves the SDK bundle", () => {
    const b = new BrowserCalling(cfg, persona, new CallGuard(limits));
    const r = b.sdk();
    expect(r.contentType).toContain("javascript");
    expect(String(r.body)).toContain("root.Twilio");
  });

  it("renders the page with the dial-in number and escapes it", () => {
    const html = renderCallPage({ persona, phoneNumber: "+15555550101", browserCalling: true, maxCallMinutes: 10 });
    expect(html).toContain("+1 (555) 555-0101");
    expect(html).toContain('src="/voice-sdk.js"');
    expect(html).toContain("Calls end after 10 minutes");
    const evil = renderCallPage({ persona, phoneNumber: '"><script>x</script>', browserCalling: false, maxCallMinutes: 10 });
    expect(evil).not.toContain("<script>x</script>");
  });

  it("reads the client IP from X-Forwarded-For", () => {
    expect(clientIp({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }, "127.0.0.1")).toBe("203.0.113.7");
    expect(clientIp({}, "127.0.0.1")).toBe("127.0.0.1");
  });
});
