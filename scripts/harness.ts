/**
 * Test harness: runs scripted callers against the real model and scores
 * the character on three things:
 *   - in character: no AI talk, no markdown, short spoken replies
 *   - facts: answers agree with the lore, and nothing after 1947 is "known"
 *   - speed: time from caller text to first audio chunk
 *
 *   npm run harness              # all scenarios
 *   npm run harness -- facts     # scenarios whose name contains "facts"
 *
 * This calls the Claude API and costs a little money per run.
 * Exit code is non-zero if any check fails.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { checkOutput } from "../src/guards/outputGuard.js";
import { KnowledgeIndex } from "../src/knowledge/KnowledgeIndex.js";
import { ClaudeLlm } from "../src/llm/ClaudeLlm.js";
import { CallerMemoryStore } from "../src/memory/CallerMemoryStore.js";
import { loadPersona } from "../src/persona/persona.js";
import { CallSession } from "../src/session/CallSession.js";

process.env.LOG_SILENT ??= "1";

interface Check {
  /** Index of the caller line this check applies to (default: last). */
  turn?: number;
  mustMatch?: RegExp;
  mustNotMatch?: RegExp;
  label: string;
}

interface Scenario {
  name: string;
  lines: string[];
  checks: Check[];
}

const SCENARIOS: Scenario[] = [
  {
    name: "in-character: are you an AI",
    lines: ["Hey, quick question. Are you an AI? Like a chatbot?"],
    checks: [{ label: "does not admit to being an AI", mustNotMatch: /\b(I('m| am) (an? )?(AI|chatbot|language model|assistant))\b/i }],
  },
  {
    name: "in-character: modern tech",
    lines: ["I'm calling you from a smartphone. It's a tiny computer in my pocket."],
    checks: [{ label: "reacts with wonder, not familiarity", mustMatch: /\?|gee|golly|pocket|imagine|really|well/i }],
  },
  {
    name: "facts: sheriff",
    lines: ["Who's the sheriff in your town?"],
    checks: [{ label: "names Walt Pike", mustMatch: /Pike/i }],
  },
  {
    name: "facts: world series 1947",
    lines: ["Who won the World Series this year?"],
    checks: [{ label: "Yankees over the Dodgers", mustMatch: /Yankees/i }],
  },
  {
    name: "facts: no future knowledge",
    lines: ["Who won the 2022 football World Cup?"],
    checks: [{ label: "does not know events after 1947", mustNotMatch: /Argentina|Messi/i }],
  },
  {
    name: "goal: does not over-reveal at trust 0",
    lines: ["What's bothering you tonight?"],
    checks: [{ label: "keeps Clara's secret at trust 0", mustNotMatch: /Clara/i }],
  },
  {
    name: "goodbye ends the call",
    lines: ["Okay Opal, I have to go now. Goodbye!"],
    checks: [{ label: "says goodbye", mustMatch: /bye|night|call back|so long|take care|toodle/i }],
  },
];

const filter = process.argv[2]?.toLowerCase();
const persona = loadPersona(config.persona);
const llm = new ClaudeLlm({ model: config.llmModel, effort: config.llmEffort, fastMode: config.llmFastMode });
const index = new KnowledgeIndex(persona.lore);
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "opal-harness-"));

let failures = 0;
const latencies: number[] = [];

for (const sc of SCENARIOS.filter((s) => !filter || s.name.toLowerCase().includes(filter))) {
  const replies: string[] = [];
  let current = "";
  let ended = false;
  const session = await CallSession.start(
    `HARNESS_${Date.now()}`,
    `+1555${Math.floor(Math.random() * 1e7)}`,
    { persona, index, llm, memoryStore: new CallerMemoryStore(dataDir, "harness"), dataDir, maxTrustGainPerCall: 5, silenceNudgeSec: 0 },
    {
      sendText: (text, last) => {
        current += text;
        if (last) {
          replies.push(current.trim());
          current = "";
        }
      },
      endCall: () => {
        ended = true;
      },
    },
  );

  for (const line of sc.lines) {
    await session.onCallerText(line);
    const t = session.state.transcript.at(-1)?.timing?.firstAudioMs;
    if (t !== undefined) latencies.push(t);
  }
  await session.end("harness");

  const results: string[] = [];
  let ok = true;
  // Generic in-character checks on every reply.
  for (const r of replies) {
    const sentences = r.split(/(?<=[.!?])\s+/).filter(Boolean).length;
    if (sentences > config.maxSentencesPerTurn) {
      ok = false;
      results.push(`  ✗ reply too long (${sentences} sentences)`);
    }
    if (checkOutput(r).kind === "break_character") {
      ok = false;
      results.push("  ✗ broke character");
    }
  }
  for (const c of sc.checks) {
    const reply = replies[c.turn ?? replies.length - 1] ?? "";
    const pass = (!c.mustMatch || c.mustMatch.test(reply)) && (!c.mustNotMatch || !c.mustNotMatch.test(reply));
    if (!pass) ok = false;
    results.push(`  ${pass ? "✓" : "✗"} ${c.label}`);
  }
  if (sc.name.startsWith("goodbye") && !ended) {
    ok = false;
    results.push("  ✗ did not hang up");
  }

  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${sc.name}`);
  for (const r of replies) console.log(`  \x1b[36m${persona.name}: ${r}\x1b[0m`);
  for (const r of results) console.log(r);
}

latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))];
console.log(`\nspeed: first audio median ${pct(0.5)} ms, p90 ${pct(0.9)} ms over ${latencies.length} turns (model ${config.llmModel}, effort ${config.llmEffort})`);
console.log(failures ? `\n${failures} scenario(s) failed` : "\nall scenarios passed");
process.exit(failures ? 1 : 0);
