import type { Message } from "./message.js";

export enum ClientType {
  IntelliJ = 0,
  MCP = 1,
}

const INTELLIJ_OFFSET = 10_000;
const MCP_OFFSET = 20_000;

type Pending = {
  client: ClientType;
  originalId: number;
  onReply: (msg: Message) => void;
};

export type Resolved = Pending;

export class Remapper {
  private pending = new Map<number, Pending>();

  remap(client: ClientType, originalId: number): number {
    return originalId + (client === ClientType.IntelliJ ? INTELLIJ_OFFSET : MCP_OFFSET);
  }

  register(client: ClientType, originalId: number, onReply: (msg: Message) => void): number {
    const remapped = this.remap(client, originalId);
    this.pending.set(remapped, { client, originalId, onReply });
    return remapped;
  }

  resolve(remappedId: number): Resolved | null {
    const entry = this.pending.get(remappedId);
    if (!entry) return null;
    this.pending.delete(remappedId);
    return entry;
  }

  forgetClient(client: ClientType): void {
    for (const [id, p] of this.pending) {
      if (p.client === client) this.pending.delete(id);
    }
  }
}
