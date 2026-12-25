/**
 * Twilio ConversationRelay WebSocket messages.
 * https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 */

export interface SetupMessage {
  type: "setup";
  sessionId: string;
  callSid: string;
  accountSid?: string;
  from: string;
  to: string;
  direction?: string;
  callerName?: string;
  customParameters?: Record<string, string>;
}

export interface PromptMessage {
  type: "prompt";
  voicePrompt: string;
  lang?: string;
  last: boolean;
}

export interface InterruptMessage {
  type: "interrupt";
  utteranceUntilInterrupt: string;
  durationUntilInterruptMs: number;
}

export interface DtmfMessage {
  type: "dtmf";
  digit: string;
}

export interface ErrorMessage {
  type: "error";
  description: string;
}

export interface InfoMessage {
  type: "info";
  name?: string;
  value?: unknown;
}

export type InboundMessage =
  | SetupMessage
  | PromptMessage
  | InterruptMessage
  | DtmfMessage
  | ErrorMessage
  | InfoMessage;

export interface OutboundText {
  type: "text";
  token: string;
  last: boolean;
  interruptible?: boolean;
  preemptible?: boolean;
}

export interface OutboundEnd {
  type: "end";
  handoffData?: string;
}

export type OutboundMessage = OutboundText | OutboundEnd;

export function parseInbound(raw: string): InboundMessage | null {
  try {
    const msg = JSON.parse(raw) as { type?: unknown };
    if (!msg || typeof msg.type !== "string") return null;
    return msg as InboundMessage;
  } catch {
    return null;
  }
}
