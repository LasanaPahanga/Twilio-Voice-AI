import fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import twilio from "twilio";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { KnowledgeIndex } from "../src/knowledge/KnowledgeIndex.js";
import { CallerMemoryStore } from "../src/memory/CallerMemoryStore.js";
import { loadPersona } from "../src/persona/persona.js";
import { createServer } from "../src/server.js";
import { FakeLlm } from "./fakes.js";

const persona = loadPersona("opal");
const AUTH_TOKEN = "test_auth_token";
const HOST = "opal.example.test";

let closeServer: (() => Promise<void>) | null = null;
afterEach(async () => {
  await closeServer?.();
  closeServer = null;
});

async function boot(llm: FakeLlm, validateSignature = false) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "opal-relay-"));
  const memoryStore = new CallerMemoryStore(dataDir, "test");
  const { server, sessions } = createServer({
    deps: {
      persona,
      index: new KnowledgeIndex(persona.lore),
      llm,
      memoryStore,
      dataDir,
      maxTrustGainPerCall: 5,
      silenceNudgeSec: 0,
    },
    publicHost: HOST,
    authToken: AUTH_TOKEN,
    validateSignature,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  closeServer = () =>
    new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    });
  return { port, dataDir, memoryStore, sessions };
}

function collect(ws: WebSocket) {
  const msgs: { type: string; token?: string; last?: boolean }[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  return msgs;
}

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("Twilio voice webhook + ConversationRelay socket", () => {
  it("returns ConversationRelay TwiML from /voice", async () => {
    const { port } = await boot(new FakeLlm());
    const res = await fetch(`http://localhost:${port}/voice`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ From: "+15550100", CallSid: "CA1" }),
    });
    const xml = await res.text();
    expect(res.headers.get("content-type")).toContain("text/xml");
    expect(xml).toContain(`url="wss://${HOST}/relay"`);
    expect(xml).toContain("welcomeGreeting=");
  });

  it("rejects webhooks without a valid Twilio signature, accepts signed ones", async () => {
    const { port } = await boot(new FakeLlm(), true);
    const params = { From: "+15550100", CallSid: "CA1" };
    const bad = await fetch(`http://localhost:${port}/voice`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    expect(bad.status).toBe(403);

    const signature = twilio.getExpectedTwilioSignature(AUTH_TOKEN, `https://${HOST}/voice`, params);
    const good = await fetch(`http://localhost:${port}/voice`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature },
      body: new URLSearchParams(params),
    });
    expect(good.status).toBe(200);
  });

  it("runs a call end to end over the socket and saves memory on hang-up", async () => {
    const llm = new FakeLlm([{ text: ["Well, hello! ", "Who's this?"] }]);
    llm.extractResult = null;
    const { port, memoryStore, dataDir, sessions } = await boot(llm);

    const ws = new WebSocket(`ws://localhost:${port}/relay`);
    const msgs = collect(ws);
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "setup", sessionId: "VX1", callSid: "CA1", from: "+15550100", to: "+15550101" }));
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Hello Opal", lang: "en-US", last: true }));

    await waitFor(() => msgs.some((m) => m.last === true));
    const spoken = msgs.filter((m) => m.type === "text").map((m) => m.token).join("");
    expect(spoken.trim()).toBe("Well, hello! Who's this?");
    expect(sessions.size).toBe(1);

    ws.close();
    await waitFor(() => sessions.size === 0);
    // Wrap-up is async after close; poll for the memory file.
    let mem = null;
    for (let i = 0; i < 100 && !mem; i++) {
      mem = await memoryStore.load("+15550100");
      if (!mem) await new Promise((r) => setTimeout(r, 20));
    }
    expect(mem?.callCount).toBe(1);
    expect((await fs.readdir(path.join(dataDir, "transcripts"))).length).toBe(1);
  });

  it("refuses unsigned websocket upgrades when validation is on", async () => {
    const { port } = await boot(new FakeLlm(), true);
    const ws = new WebSocket(`ws://localhost:${port}/relay`);
    const err = await new Promise<Error>((r) => ws.once("error", r));
    expect(String(err)).toMatch(/403/);
  });
});
