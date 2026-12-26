import { createAgentConnectApp } from "./agentConnect/agentConnectApp.js";
import { config } from "./config.js";
import { KnowledgeIndex } from "./knowledge/KnowledgeIndex.js";
import { ClaudeLlm } from "./llm/ClaudeLlm.js";
import { log } from "./log.js";
import { CallerMemoryStore } from "./memory/CallerMemoryStore.js";
import { loadPersona } from "./persona/persona.js";
import { assertProductionConfig, createServer } from "./server.js";
import type { CallDeps } from "./session/CallSession.js";

/**
 * Entry point. Two transports share the same Character Agent:
 *
 *   TRANSPORT=agent-connect (default)  Twilio Agent Connect SDK
 *       webhook  POST https://<host>/twiml
 *   TRANSPORT=relay                    raw ConversationRelay WebSocket
 *       webhook  POST https://<host>/voice
 */

const persona = loadPersona(config.persona);
const index = new KnowledgeIndex(persona.lore);
const llm = new ClaudeLlm({ model: config.llmModel, effort: config.llmEffort, fastMode: config.llmFastMode });

const deps: CallDeps = {
  persona,
  index,
  llm,
  memoryStore: new CallerMemoryStore(config.dataDir, process.env.CALLER_KEY_SALT || undefined),
  dataDir: config.dataDir,
  maxTrustGainPerCall: config.maxTrustGainPerCall,
  silenceNudgeSec: config.silenceNudgeSec,
};
const voiceOverride = process.env.TTS_VOICE || undefined;
const startup = { persona: persona.id, loreChunks: index.size, model: config.llmModel, effort: config.llmEffort };

let stop: () => Promise<void>;

if (config.transport === "relay") {
  assertProductionConfig();
  const { server, sessions } = createServer({
    deps,
    publicHost: config.publicHost,
    authToken: config.twilioAuthToken,
    validateSignature: config.validateTwilioSignature,
    voiceOverride,
  });
  server.listen(config.port, () => {
    log.info("server listening", { transport: "relay", port: config.port, voiceWebhook: `https://${config.publicHost}/voice`, ...startup });
  });
  stop = async () => {
    await sessions.endAll("server shutdown");
    await new Promise<void>((r) => server.close(() => r()));
  };
} else {
  // TAC reads TWILIO_* settings itself; let PUBLIC_HOST stand in for its domain.
  if (!process.env.TWILIO_VOICE_PUBLIC_DOMAIN && config.publicHost) {
    process.env.TWILIO_VOICE_PUBLIC_DOMAIN = config.publicHost;
  }
  const app = await createAgentConnectApp({ deps, port: config.port, voiceOverride });
  await app.server.start();
  log.info("server listening", {
    transport: "agent-connect",
    port: config.port,
    voiceWebhook: `https://${process.env.TWILIO_VOICE_PUBLIC_DOMAIN ?? "<TWILIO_VOICE_PUBLIC_DOMAIN>"}/twiml`,
    ...startup,
  });
  stop = () => app.stop();
}

const shutdown = async (signal: string) => {
  log.info("shutting down", { signal });
  setTimeout(() => process.exit(0), 8000).unref();
  await stop().catch((err) => log.error("shutdown error", { error: String(err) }));
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
