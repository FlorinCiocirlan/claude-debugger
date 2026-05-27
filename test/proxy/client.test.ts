import { describe, it, expect, vi } from "vitest";
import { Client } from "../../src/proxy/client.js";
import { Fanout } from "../../src/proxy/fanout.js";
import { Remapper, ClientType } from "../../src/proxy/remapper.js";
import { startMockChrome } from "../helpers/mockChrome.js";

describe("Client", () => {
  it("connects and sends a frame to the upstream", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.enable") {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const replies: any[] = [];
    const remapped = remapper.register(ClientType.MCP, 1, (m) => replies.push(m));
    client.send({ id: remapped, method: "Debugger.enable" });

    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0].id).toBe(1);

    await client.close();
    await mock.close();
  });

  it("publishes events to the fanout", async () => {
    const mock = await startMockChrome(() => {});
    const fanout = new Fanout();
    const remapper = new Remapper();
    const seen: any[] = [];
    fanout.subscribe("test", (m) => seen.push(m));
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);
    mock.emit({ method: "Debugger.paused", params: { reason: "breakpoint" } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].method).toBe("Debugger.paused");
    await client.close();
    await mock.close();
  });

  it("routes unknown-id responses to unresolvedHandler", async () => {
    const mock = await startMockChrome(() => {});
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const unresolved: any[] = [];
    client.setUnresolvedHandler((id, msg) => unresolved.push({ id, msg }));
    mock.emit({ id: 10042, result: { ok: true } });
    await vi.waitFor(() => expect(unresolved).toHaveLength(1));
    expect(unresolved[0].id).toBe(10042);

    await client.close();
    await mock.close();
  });
});
