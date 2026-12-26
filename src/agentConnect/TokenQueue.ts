/**
 * A push-based async iterable of text chunks.
 *
 * The Character Agent pushes speakable chunks as they come out of the sentence
 * streamer; Agent Connect's `sendStreamingResponse` pulls them and forwards
 * each one to ConversationRelay as a text token. `close()` ends the stream,
 * after which Agent Connect sends the final `last: true` marker.
 */
export class TokenQueue implements AsyncIterable<string> {
  private readonly items: string[] = [];
  private waiter: ((r: IteratorResult<string>) => void) | null = null;
  private closed = false;

  push(chunk: string): void {
    if (this.closed || !chunk) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: chunk, done: false });
    } else {
      this.items.push(chunk);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: undefined, done: true });
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<string> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiter = resolve;
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
