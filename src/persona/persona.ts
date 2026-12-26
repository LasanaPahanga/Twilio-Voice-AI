import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const PersonaSchema = z.object({
  id: z.string(),
  name: z.string(),
  tagline: z.string(),
  voice: z.object({
    ttsProvider: z.string().default("ElevenLabs"),
    voice: z.string().default(""),
    language: z.string().default("en-US"),
  }),
  greetings: z.object({
    new: z.string(),
    returning: z.string(),
    returningNoName: z.string(),
  }),
  fillers: z.array(z.string()).min(1),
  deflections: z.object({
    injection: z.string(),
    abuse: z.string(),
    abuseHangup: z.string(),
    error: z.string(),
    silence: z.string(),
    timeUp: z.string().optional(),
    offShift: z.string().optional(),
  }),
  farewell: z.string(),
  persona: z.string(),
  rules: z.array(z.string()),
  goal: z.object({
    summary: z.string(),
    completeNote: z.string(),
    stages: z
      .array(z.object({ minTrust: z.number(), reveal: z.string() }))
      .min(1),
  }),
  moods: z.array(z.string()).min(1),
  initialMood: z.string(),
});

export type PersonaConfig = z.infer<typeof PersonaSchema>;

export interface LoreDocument {
  id: string;
  title: string;
  text: string;
}

export interface Persona extends PersonaConfig {
  lore: LoreDocument[];
}

export function personasRoot(): string {
  return path.resolve(process.cwd(), "personas");
}

export function loadPersona(id: string, root = personasRoot()): Persona {
  const dir = path.join(root, id);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "persona.json"), "utf8"));
  const parsed = PersonaSchema.parse(raw);

  const loreDir = path.join(dir, "lore");
  const lore: LoreDocument[] = fs.existsSync(loreDir)
    ? fs
        .readdirSync(loreDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((file) => {
          const text = fs.readFileSync(path.join(loreDir, file), "utf8");
          const title = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? file;
          return { id: file.replace(/\.md$/, ""), title, text };
        })
    : [];

  return { ...parsed, lore };
}

/** Highest goal stage the caller has unlocked for a given trust level. */
export function stageForTrust(persona: Persona, trust: number): number {
  let stage = 0;
  persona.goal.stages.forEach((s, i) => {
    if (trust >= s.minTrust) stage = i;
  });
  return stage;
}
