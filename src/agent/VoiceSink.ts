/**
 * Where the character's words go. ConversationRelay implements this for live
 * calls; the text harness and tests implement it to capture output.
 */
export interface VoiceSink {
  /** Speak a chunk. `last` marks the end of the reply. */
  sendText(text: string, last: boolean): void;
  /** Hang up after the queued speech finishes. */
  endCall(reason: string): void;
}
