import { describe, it, expect, beforeEach } from "vitest";
import { WebSocket } from "ws";
import { allTools, resetSessionForTests } from "../src/mcp/tools.js";
import { startMockChrome } from "./helpers/mockChrome.js";

function handler(name: string) {
  const t = allTools().find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t.handler;
}

describe("integration: MCP + proxy + IntelliJ-like client + mock Chrome", () => {
  beforeEach(() => resetSessionForTests());

  it("both clients can issue commands and both receive a shared paused event", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: { method: msg.method } }));
    });

    // MCP connect — proxy_port must be a real port for the IntelliJ-side test below
    const connect = await handler("debug_connect")({ chrome_http_base: mock.httpBase, use_proxy: true, proxy_port: 0 });
    expect(connect.isError).toBeFalsy();
    const match = (connect.content[0]!.text as string).match(/listening on :(\d+)/);
    expect(match).toBeTruthy();
    const proxyPort = Number(match![1]);
    expect(proxyPort).toBeGreaterThan(0);

    // IntelliJ-like client connects through the proxy
    const ij = new WebSocket(`ws://localhost:${proxyPort}/devtools/page/mock`);
    await new Promise<void>((r) => ij.once("open", () => r()));
    const ijReplies: any[] = [];
    const ijEvents: any[] = [];
    ij.on("message", (data) => {
      const m = JSON.parse(data.toString());
      if (m.id !== undefined) ijReplies.push(m); else ijEvents.push(m);
    });
    ij.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1+1" } }));

    // MCP command in parallel
    const evalResult = await handler("debug_evaluate")({ expression: "2+2" });
    expect(evalResult.isError).toBeFalsy();

    await new Promise((r) => setTimeout(r, 50));
    expect(ijReplies.find((r) => r.id === 1)).toBeTruthy();

    mock.emit({ method: "Debugger.paused", params: { reason: "breakpoint", callFrames: [] } });
    await new Promise((r) => setTimeout(r, 50));
    expect(ijEvents.find((e) => e.method === "Debugger.paused")).toBeTruthy();

    const stack = await handler("debug_get_call_stack")({});
    expect(stack.content[0]!.text).toMatch(/empty call stack|#0/);

    ij.close();
    await handler("debug_disconnect")({});
    await mock.close();
  });
});
