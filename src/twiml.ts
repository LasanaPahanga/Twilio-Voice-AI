import type { Persona } from "./persona/persona.js";

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface RelayTwimlOptions {
  wsUrl: string;
  actionUrl: string;
  greeting: string;
  persona: Persona;
  voiceOverride?: string;
}

/**
 * TwiML that hands the call to ConversationRelay. The greeting is spoken by
 * Twilio the moment the call connects, so there is no LLM round trip before the
 * caller hears the character.
 */
export function relayTwiml(o: RelayTwimlOptions): string {
  const v = o.persona.voice;
  const voice = o.voiceOverride || v.voice;
  const hints = ["Opal", "Halloway", "Bellweather", "Marrow", "Clara", "Juniper", "switchboard"].join(",");
  const attrs: Record<string, string> = {
    url: o.wsUrl,
    welcomeGreeting: o.greeting,
    welcomeGreetingInterruptible: "speech",
    language: v.language,
    ttsProvider: v.ttsProvider,
    ...(voice ? { voice } : {}),
    interruptible: "speech",
    interruptSensitivity: "medium",
    elevenlabsTextNormalization: "on",
    hints,
  };
  const attrText = Object.entries(attrs)
    .map(([k, val]) => `${k}="${escapeXml(val)}"`)
    .join(" ");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Response><Connect action="${escapeXml(o.actionUrl)}">` +
    `<ConversationRelay ${attrText} />` +
    `</Connect></Response>`
  );
}

export function hangupTwiml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`;
}

export function sayTwiml(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${escapeXml(text)}</Say><Hangup/></Response>`;
}
