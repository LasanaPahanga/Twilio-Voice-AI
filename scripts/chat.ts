/**
 * Talk to the character in your terminal, using the same session, agent,
 * guards and memory as a phone call, but typed text instead of speech.
 *
 *   npm run chat                       # new caller
 *   npm run chat -- --from +15550100   # pick a caller id (to test memory)
 *
 * Type /bye to hang up (this saves caller memory), /state to show mood and trust.
 */
import readline from "node:readline/promises";
import { config } from "../src/config.js";
import { KnowledgeIndex } from "../src/knowledge/KnowledgeIndex.js";
import { ClaudeLlm } from "../src/llm/ClaudeLlm.js";
import { CallerMemoryStore } from "../src/memory/CallerMemoryStore.js";
import { loadPersona } from "../src/persona/persona.js";
import { CallSession } from "../src/session/CallSession.js";

process.env.LOG_SILENT ??= "1";

const fromIdx = process.argv.indexOf("--from");
const from = fromIdx > 0 ? process.argv[fromIdx + 1]! : "+15550000";

const persona = loadPersona(config.persona);
const llm = new ClaudeLlm({ model: config.llmModel, effort: config.llmEffort, fastMode: config.llmFastMode });

let hungUp = false;
const session = await CallSession.start(
  `CHAT_${Date.now()}`,
  from,
  {
    persona,
    index: new KnowledgeIndex(persona.lore),
    llm,
    memoryStore: new CallerMemoryStore(config.dataDir, process.env.CALLER_KEY_SALT || undefined),
    dataDir: config.dataDir,
    maxTrustGainPerCall: config.maxTrustGainPerCall,
    silenceNudgeSec: 0,
  },
  {
    sendText: (text, last) => {
      if (text) process.stdout.write(`\x1b[36m${text}\x1b[0m`);
      if (last) process.stdout.write("\n");
    },
    endCall: (reason) => {
      hungUp = true;
      process.stdout.write(`\n\x1b[90m[${persona.name} hung up: ${reason}]\x1b[0m\n`);
    },
  },
);

console.log(`\x1b[90m${persona.name} — ${persona.tagline}\nmodel ${config.llmModel}, effort ${config.llmEffort}\x1b[0m\n`);
console.log(`\x1b[36m${session.state.greeting}\x1b[0m`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
while (!hungUp) {
  const line = (await rl.question("\x1b[33myou> \x1b[0m")).trim();
  if (!line) continue;
  if (line === "/bye") break;
  if (line === "/state") {
    const s = session.state;
    console.log(`\x1b[90mmood=${s.mood} trust=${s.trust} stage=${s.goalStage} complete=${s.goalComplete} name=${s.callerName ?? "?"}\x1b[0m`);
    continue;
  }
  await session.onCallerText(line);
  const t = session.state.transcript.at(-1)?.timing;
  if (t) console.log(`\x1b[90m  first audio ${t.firstAudioMs ?? "-"} ms, total ${t.totalMs} ms\x1b[0m`);
}
rl.close();
console.log("\x1b[90msaving memory...\x1b[0m");
await session.end("chat ended");
process.exit(0);
