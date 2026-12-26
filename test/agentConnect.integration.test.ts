import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import twilio from "twilio";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createAgentConnectApp } from "../src/agentConnect/agentConnectApp.js";
import { TokenQueue } from "../src/agentConnect/TokenQueue.js";
import { CallGuard } from "../src/guard/CallGuard.js";
import { BrowserCalling } from "../src/web/browserCalling.js";
import { KnowledgeIndex } from "../src/knowledge/KnowledgeIndex.js";
import { CallerMemoryStore } from "../src/memory/CallerMemoryStore.js";
import { loadPersona } from "../src/persona/persona.js";
import { FakeLlm } from "./fakes.js";

const persona = loadPersona("opal");
const AUTH_TOKEN = "test_auth_token_0123456789abcdef";
const HOST = "opal.example.test";
const OUR_NUMBER = "+15550101";
const CALLER = "+15550100";

beforeAll(() => {
  process.env.TAC_ANALYTICS_DISABLED = "true";
});

let stopApp: (() => Promise<void>) | null = null;
afterEach(async () => {
  await stopApp?.();
  stopApp = null;
});

async function boot(llm: FakeLlm, extras: { guard?: CallGuard; browser?: BrowserCalling } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "opal-tac-"));
  const memoryStore = new CallerMemoryStore(dataDir, "test");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const app = await createAgentConnectApp({
    deps: {
      persona,
      index: new KnowledgeIndex(persona.lore),
      llm,
      memoryStore,
      dataDir,
      maxTrustGainPerCall: 5,
      silenceNudgeSec: 0,
    },
    tacConfig: {
      accountSid: "AC00000000000000000000000000000000",
      authToken: AUTH_TOKEN,
      apiKey: "SK00000000000000000000000000000000",
      apiSecret: "secret",
      phoneNumber: OUR_NUMBER,
      voicePublicDomain: HOST,
    },
    port,
    host: "127.0.0.1",
    hangupDelayMs: 10,
    ...extras,
  });
  await app.server.start();
  stopApp = () => app.stop();
  return { app, port, memoryStore, dataDir };
}

const forwarded = { "X-Forwarded-Proto": "https", "X-Forwarded-Host": HOST };

async function postTwiml(port: number, params: Record<string, string>, signed = true) {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", ...forwarded };
  if (signed) headers["X-Twilio-Signature"] = twilio.getExpectedTwilioSignature(AUTH_TOKEN, `https://${HOST}/twiml`, params);
  return fetch(`http://127.0.0.1:${port}/twiml`, { method: "POST", headers, body: new URLSearchParams(params) });
}

async function openRelay(port: number) {
  const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, `wss://${HOST}/ws`, {});
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { ...forwarded, "X-Twilio-Signature": signature } });
  const msgs: { type: string; token?: string; last?: boolean; handoffData?: string }[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return { ws, msgs };
}

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const setup = (callSid: string) =>
  JSON.stringify({
    type: "setup",
    sessionId: "VX1",
    accountSid: "AC00000000000000000000000000000000",
    parentCallSid: "",
    callSid,
    from: CALLER,
    to: OUR_NUMBER,
    forwardedFrom: "",
    callType: "PSTN",
    callerName: "",
    direction: "inbound",
    callStatus: "RINGING",
    customParameters: {},
  });
const prompt = (text: string) => JSON.stringify({ type: "prompt", voicePrompt: text, lang: "en-US", last: true });

describe("TokenQueue", () => {
  it("delivers pushed chunks in order and ends on close", async () => {
    const q = new TokenQueue();
    const seen: string[] = [];
    const done = (async () => {
      for await (const c of q) seen.push(c);
    })();
    q.push("a");
    await new Promise((r) => setTimeout(r, 5));
    q.push("b");
    q.close();
    q.push("ignored");
    await done;
    expect(seen).toEqual(["a", "b"]);
  });
});

describe("Twilio Agent Connect transport", () => {
  it("answers the voice webhook with ConversationRelay TwiML and Opal's greeting", async () => {
    const { port } = await boot(new FakeLlm());
    const res = await postTwiml(port, { From: CALLER, To: OUR_NUMBER, CallSid: "CA1", AccountSid: "AC00000000000000000000000000000000" });
    const xml = await res.text();
    expect(res.status).toBe(200);
    expect(xml).toContain("<ConversationRelay");
    expect(xml).toContain(`wss://${HOST}/ws`);
    expect(xml).toContain("Bellweather Exchange");
    expect(xml).toContain('interruptible="speech"');
  });

  it("rejects unsigned webhooks", async () => {
    const { port } = await boot(new FakeLlm());
    const res = await postTwiml(port, { From: CALLER, To: OUR_NUMBER, CallSid: "CA1" }, false);
    expect(res.status).toBe(403);
  });

  it("streams a reply over the relay socket and saves memory on hang-up", async () => {
    const llm = new FakeLlm([{ text: ["Well, hello! ", "Who's this?"] }]);
    const { port, memoryStore, dataDir } = await boot(llm);
    const { ws, msgs } = await openRelay(port);
    ws.send(setup("CA_stream"));
    ws.send(prompt("Hello Opal"));

    await waitFor(() => msgs.some((m) => m.type === "text" && m.last === true));
    const spoken = msgs.filter((m) => m.type === "text").map((m) => m.token).join("");
    expect(spoken.trim()).toBe("Well, hello! Who's this?");
    expect(msgs.filter((m) => m.type === "text" && !m.last).length).toBeGreaterThanOrEqual(2);
    expect(llm.requests[0]!.messages.at(-2)).toEqual({ role: "user", content: "Hello Opal" });

    ws.close();
    let mem = null;
    for (let i = 0; i < 150 && !mem; i++) {
      mem = await memoryStore.load(CALLER);
      if (!mem) await new Promise((r) => setTimeout(r, 20));
    }
    expect(mem?.callCount).toBe(1);
    expect((await fs.readdir(path.join(dataDir, "transcripts"))).length).toBe(1);
  });

  it("stops speaking on interrupt and keeps only what the caller heard", async () => {
    const llm = new FakeLlm([
      { text: ["Line seven lit up again. ", "It traces to Juniper Street. ", "And more. ", "And more still."], delayMs: 40 },
      { text: ["Oh! Go ahead, hon."] },
    ]);
    const { port, app } = await boot(llm);
    const { ws, msgs } = await openRelay(port);
    ws.send(setup("CA_int"));
    ws.send(prompt("What's on your mind?"));
    await waitFor(() => msgs.some((m) => m.type === "text" && m.token?.includes("Line seven")));
    ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Line seven lit up", durationUntilInterruptMs: 900 }));
    ws.send(prompt("Wait, what's line seven?"));

    await waitFor(() => msgs.some((m) => m.token?.includes("Go ahead")));
    const spoken = msgs.map((m) => m.token ?? "").join("");
    expect(spoken).not.toContain("And more still");

    const session = await app.calls.get("CA_int")!.session;
    const assistantTurns = session.state.history.filter((h) => h.role === "assistant").map((h) => h.content);
    expect(assistantTurns).toContain("Line seven lit up...");
    // The second request saw the trimmed history, not the unspoken text.
    const sentAssistant = llm.requests[1]!.messages.filter((m) => m.role === "assistant").map((m) => m.content);
    expect(sentAssistant).toContain("Line seven lit up...");
    expect(JSON.stringify(sentAssistant)).not.toContain("Juniper Street");
    ws.close();
  });

  it("speaks the farewell and ends the session when Opal hangs up", async () => {
    const llm = new FakeLlm([{ tool: { name: "end_call", input: { farewell: "Toodle-oo, hon!" } } }]);
    const { port } = await boot(llm);
    const { ws, msgs } = await openRelay(port);
    ws.send(setup("CA_bye"));
    ws.send(prompt("Bye Opal"));
    await waitFor(() => msgs.some((m) => m.type === "end"));
    expect(msgs.map((m) => m.token ?? "").join("")).toContain("Toodle-oo, hon!");
    expect(JSON.parse(msgs.find((m) => m.type === "end")!.handoffData!)).toEqual({ reason: "goodbye" });
    ws.close();
  });

  it("turns away a caller over the daily limit before TAC answers", async () => {
    const guard = new CallGuard({ maxCallsPerCallerPerDay: 1, maxConcurrentCalls: 5, maxCallsPerDay: 100, tokensPerIpPerHour: 10 });
    guard.callStarted("CA_old", CALLER);
    guard.callEnded("CA_old");
    const { port } = await boot(new FakeLlm(), { guard });
    const res = await postTwiml(port, { From: CALLER, To: OUR_NUMBER, CallSid: "CA2" });
    const xml = await res.text();
    expect(xml).toContain("<Say>");
    expect(xml).toContain("off shift");
    expect(xml).not.toContain("ConversationRelay");
    // Another caller still gets through.
    const ok = await postTwiml(port, { From: "+15550199", To: OUR_NUMBER, CallSid: "CA3" });
    expect(await ok.text()).toContain("<ConversationRelay");
  });

  it("counts live calls and frees the slot when a caller hangs up without speaking", async () => {
    const guard = new CallGuard({ maxCallsPerCallerPerDay: 10, maxConcurrentCalls: 5, maxCallsPerDay: 100, tokensPerIpPerHour: 10 });
    const { port, app } = await boot(new FakeLlm(), { guard });
    const { ws } = await openRelay(port);
    ws.send(setup("CA_silent"));
    await waitFor(() => guard.activeCalls === 1);
    ws.close();
    await waitFor(() => guard.activeCalls === 0 && app.calls.size === 0, 5000);
  });

  it("serves the browser call page and voice tokens", async () => {
    const guard = new CallGuard({ maxCallsPerCallerPerDay: 10, maxConcurrentCalls: 5, maxCallsPerDay: 100, tokensPerIpPerHour: 10 });
    const browser = new BrowserCalling(
      {
        accountSid: "AC00000000000000000000000000000000",
        apiKey: "SK00000000000000000000000000000000",
        apiSecret: "secret",
        twimlAppSid: "AP00000000000000000000000000000000",
        phoneNumber: OUR_NUMBER,
        maxCallSeconds: 600,
      },
      persona,
      guard,
    );
    const { port } = await boot(new FakeLlm(), { guard, browser });
    const page = await fetch(`http://127.0.0.1:${port}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("Ring the");
    const sdk = await fetch(`http://127.0.0.1:${port}/voice-sdk.js`);
    expect(sdk.status).toBe(200);
    const tok = await fetch(`http://127.0.0.1:${port}/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ identity: "opal-0123456789abcdef" }),
    });
    expect(tok.status).toBe(200);
    expect((await tok.json()).identity).toBe("opal-0123456789abcdef");
  });
});
