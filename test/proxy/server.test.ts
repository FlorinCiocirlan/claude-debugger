import { describe, it, expect, vi } from "vitest";
import { WebSocket } from "ws";
import { ProxyServer } from "../../src/proxy/server.js";
import { Fanout } from "../../src/proxy/fanout.js";
import { Remapper, ClientType } from "../../src/proxy/remapper.js";
import { Client } from "../../src/proxy/client.js";
import { startMockChrome } from "../helpers/mockChrome.js";

describe("ProxyServer HTTP", () => {
  it("rewrites localhost:<chromePort> to localhost:<proxyPort> in /json responses", async () => {
    const mock = await startMockChrome(() => {});
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const server = new ProxyServer({ fanout, remapper, client, chromeHttpBase: mock.httpBase, chromeHost: `localhost:${mock.port}` });
    const proxyPort = await server.listen(0);

    const res = await fetch(`http://localhost:${proxyPort}/json`);
    const body = await res.text();
    expect(body).toContain(`localhost:${proxyPort}`);
    expect(body).not.toContain(`localhost:${mock.port}`);

    await server.close();
    await client.close();
    await mock.close();
  });

  it("returns 404 for unknown paths from Chrome verbatim", async () => {
    const mock = await startMockChrome(() => {});
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const server = new ProxyServer({ fanout, remapper, client, chromeHttpBase: mock.httpBase, chromeHost: `localhost:${mock.port}` });
    const proxyPort = await server.listen(0);

    const res = await fetch(`http://localhost:${proxyPort}/no-such-thing`);
    expect(res.status).toBe(404);

    await server.close();
    await client.close();
    await mock.close();
  });

  it("rewritten body length matches reported content-length", async () => {
    const mock = await startMockChrome(() => {});
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);
    const server = new ProxyServer({ fanout, remapper, client, chromeHttpBase: mock.httpBase, chromeHost: `localhost:${mock.port}` });
    const proxyPort = await server.listen(0);

    const res = await fetch(`http://localhost:${proxyPort}/json`);
    const body = await res.text();
    const reported = res.headers.get("content-length");
    if (reported !== null) {
      // Compare byte length (not character length) for correctness.
      expect(Number(reported)).toBe(Buffer.byteLength(body, "utf8"));
    }
    await server.close();
    await client.close();
    await mock.close();
  });
});

describe("ProxyServer WS", () => {
  it("forwards an IntelliJ command, remaps the id, and routes the response back", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: { echoed: msg.method } }));
    });
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const server = new ProxyServer({ fanout, remapper, client, chromeHttpBase: mock.httpBase, chromeHost: `localhost:${mock.port}` });
    const proxyPort = await server.listen(0);

    const ij = new WebSocket(`ws://localhost:${proxyPort}/devtools/page/mock`);
    await new Promise<void>((r) => ij.once("open", () => r()));

    const replies: any[] = [];
    ij.on("message", (data) => replies.push(JSON.parse(data.toString())));
    ij.send(JSON.stringify({ id: 1, method: "Debugger.enable" }));

    await vi.waitFor(() => expect(replies.some((r) => r.id === 1)).toBe(true));
    const reply = replies.find((r) => r.id === 1);
    expect(reply.result).toEqual({ echoed: "Debugger.enable" });

    ij.close();
    await server.close();
    await client.close();
    await mock.close();
  });

  it("mirrors IntelliJ Debugger.setBreakpointByUrl / removeBreakpoint via the breakpoint mirror hook", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.setBreakpointByUrl") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "ij-bp-1", locations: [] } }));
      } else if (msg.method === "Debugger.removeBreakpoint") {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const server = new ProxyServer({ fanout, remapper, client, chromeHttpBase: mock.httpBase, chromeHost: `localhost:${mock.port}` });
    const setCalls: Array<{ req: any; reply: any }> = [];
    const removeCalls: any[] = [];
    server.setBreakpointMirror({
      onSet: (req, reply) => setCalls.push({ req, reply }),
      onRemove: (req) => removeCalls.push(req),
    });
    const proxyPort = await server.listen(0);

    const ij = new WebSocket(`ws://localhost:${proxyPort}/devtools/page/mock`);
    await new Promise<void>((r) => ij.once("open", () => r()));

    ij.send(JSON.stringify({ id: 1, method: "Debugger.setBreakpointByUrl", params: { urlRegex: "a\\.js", lineNumber: 3 } }));
    await vi.waitFor(() => expect(setCalls.length).toBe(1));
    expect(setCalls[0]!.reply.result).toEqual({ breakpointId: "ij-bp-1", locations: [] });
    expect((setCalls[0]!.req.params as any).urlRegex).toBe("a\\.js");

    ij.send(JSON.stringify({ id: 2, method: "Debugger.removeBreakpoint", params: { breakpointId: "ij-bp-1" } }));
    await vi.waitFor(() => expect(removeCalls.length).toBe(1));
    expect((removeCalls[0]!.params as any).breakpointId).toBe("ij-bp-1");

    ij.close();
    await server.close();
    await client.close();
    await mock.close();
  });

  it("broadcasts events to every connected IntelliJ socket", async () => {
    const mock = await startMockChrome(() => {});
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    const server = new ProxyServer({ fanout, remapper, client, chromeHttpBase: mock.httpBase, chromeHost: `localhost:${mock.port}` });
    const proxyPort = await server.listen(0);

    const a = new WebSocket(`ws://localhost:${proxyPort}/devtools/page/mock`);
    const b = new WebSocket(`ws://localhost:${proxyPort}/devtools/page/mock`);
    await Promise.all([
      new Promise<void>((r) => a.once("open", () => r())),
      new Promise<void>((r) => b.once("open", () => r())),
    ]);

    const seenA: any[] = []; const seenB: any[] = [];
    a.on("message", (d) => seenA.push(JSON.parse(d.toString())));
    b.on("message", (d) => seenB.push(JSON.parse(d.toString())));

    mock.emit({ method: "Debugger.paused", params: { reason: "breakpoint" } });

    await vi.waitFor(() => {
      expect(seenA.some((m) => m.method === "Debugger.paused")).toBe(true);
      expect(seenB.some((m) => m.method === "Debugger.paused")).toBe(true);
    });

    a.close(); b.close();
    await server.close();
    await client.close();
    await mock.close();
  });
});
