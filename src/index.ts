import { config } from "./config.js";
import { KnowledgeIndex } from "./knowledge/KnowledgeIndex.js";
import { ClaudeLlm } from "./llm/ClaudeLlm.js";
import { log } from "./log.js";
import { CallerMemoryStore } from "./memory/CallerMemoryStore.js";
import { loadPersona } from "./persona/persona.js";
import { assertProductionConfig, createServer } from "./server.js";

assertProductionConfig();

const persona = loadPersona(config.persona);
const index = new KnowledgeIndex(persona.lore);
const llm = new ClaudeLlm({ model: config.llmModel, effort: config.llmEffort, fastMode: config.llmFastMode });

const { server, sessions } = createServer({
  deps: {
    persona,
    index,
    llm,
    memoryStore: new CallerMemoryStore(config.dataDir, process.env.CALLER_KEY_SALT || undefined),
    dataDir: config.dataDir,
    maxTrustGainPerCall: config.maxTrustGainPerCall,
    silenceNudgeSec: config.silenceNudgeSec,
  },
  publicHost: config.publicHost,
  authToken: config.twilioAuthToken,
  validateSignature: config.validateTwilioSignature,
  voiceOverride: process.env.TTS_VOICE || undefined,
});

server.listen(config.port, () => {
  log.info("server listening", {
    port: config.port,
    voiceWebhook: `https://${config.publicHost}/voice`,
    persona: persona.id,
    loreChunks: index.size,
    model: config.llmModel,
    effort: config.llmEffort,
  });
});

const shutdown = async (signal: string) => {
  log.info("shutting down", { signal });
  await sessions.endAll("server shutdown");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
