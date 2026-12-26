import "dotenv/config";

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export type Effort = "low" | "medium" | "high";

export const config = {
  /** "agent-connect" (Twilio Agent Connect SDK, default) or "relay" (raw ConversationRelay). */
  transport: (process.env.TRANSPORT || "agent-connect") as "agent-connect" | "relay",
  port: Number(process.env.PORT ?? 8080),
  publicHost: process.env.PUBLIC_HOST ?? "",
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN ?? "",
  validateTwilioSignature: bool(process.env.VALIDATE_TWILIO_SIGNATURE, true),

  llmModel: process.env.LLM_MODEL || "claude-opus-5-5",
  llmEffort: (process.env.LLM_EFFORT || "low") as Effort,
  llmFastMode: bool(process.env.LLM_FAST_MODE, false),

  persona: process.env.PERSONA || "opal",
  dataDir: process.env.DATA_DIR || "./data",

  /** Hard limits that keep a voice turn short and bounded. */
  maxToolCallsPerTurn: 2,
  maxSentencesPerTurn: 4,
  maxCallerTextChars: 600,
  /** Trust can rise at most this much in one call, so the story spans calls. */
  maxTrustGainPerCall: Number(process.env.MAX_TRUST_GAIN_PER_CALL ?? 5),
  /** Seconds of caller silence before the character checks in (0 = off). */
  silenceNudgeSec: Number(process.env.SILENCE_NUDGE_SEC ?? 10),
  abuseStrikesBeforeHangup: 3,

  /** Budget protection for a public demo (see src/guard/CallGuard.ts). */
  maxCallSeconds: Number(process.env.MAX_CALL_SECONDS ?? 600),
  maxCallsPerCallerPerDay: Number(process.env.MAX_CALLS_PER_CALLER_PER_DAY ?? 10),
  maxConcurrentCalls: Number(process.env.MAX_CONCURRENT_CALLS ?? 5),
  maxCallsPerDay: Number(process.env.MAX_CALLS_PER_DAY ?? 150),
  tokensPerIpPerHour: Number(process.env.TOKENS_PER_IP_PER_HOUR ?? 10),

  /** Browser calling (Twilio Voice JavaScript SDK). Needs a TwiML App. */
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID ?? "",
  twilioApiKey: process.env.TWILIO_API_KEY ?? "",
  twilioApiSecret: process.env.TWILIO_API_SECRET ?? "",
  twimlAppSid: process.env.TWILIO_TWIML_APP_SID ?? "",
  phoneNumber: process.env.TWILIO_PHONE_NUMBER ?? "",
};
