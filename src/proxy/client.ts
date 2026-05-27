import { WebSocket } from "ws";
import { parseMessage, isEvent, isResponse, type Message } from "./message.js";
import type { Fanout } from "./fanout.js";
import type { Remapper } from "./remapper.js";

export type UnresolvedHandler = (remappedId: number, msg: Message) => void;

export class Client {
  private ws: WebSocket | null = null;
  private unresolvedHandler: UnresolvedHandler | null = null;

  constructor(private fanout: Fanout, private remapper: Remapper) {}

  connect(wsUrl: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      ws.on("open", () => {
        this.ws = ws;
        resolve();
      });
      ws.once("error", (err) => reject(err));
      ws.on("message", (data) => this.onMessage(data.toString()));
    });
  }

  setUnresolvedHandler(fn: UnresolvedHandler | null): void {
    this.unresolvedHandler = fn;
  }

  send(msg: Message): void {
    if (!this.ws) throw new Error("Client not connected");
    this.ws.send(JSON.stringify(msg));
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.ws) return resolve();
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }

  private onMessage(raw: string): void {
    const msg = parseMessage(raw);
    if (!msg) return;
    if (isEvent(msg)) {
      this.fanout.publish(msg);
      return;
    }
    if (isResponse(msg)) {
      const resolved = this.remapper.resolve(msg.id!);
      if (resolved) {
        resolved.onReply({ ...msg, id: resolved.originalId });
      } else if (this.unresolvedHandler) {
        this.unresolvedHandler(msg.id!, msg);
      }
    }
  }
}
