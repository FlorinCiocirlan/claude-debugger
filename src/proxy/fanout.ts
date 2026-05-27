import type { Message } from "./message.js";

export type Handler = (msg: Message) => void;

export class Fanout {
  private subs = new Map<string, Handler>();

  subscribe(id: string, handler: Handler): void {
    this.subs.set(id, handler);
  }

  unsubscribe(id: string): void {
    this.subs.delete(id);
  }

  publish(msg: Message): void {
    for (const handler of this.subs.values()) {
      try {
        handler(msg);
      } catch (err) {
        process.stderr.write(`[fanout] subscriber threw: ${(err as Error).message}\n`);
      }
    }
  }
}
