import { describe, it, expect, beforeEach } from "vitest";
import { allTools, resetSessionForTests } from "../../src/mcp/tools.js";
import { startMockChrome } from "../helpers/mockChrome.js";

function handler(name: string) {
  const tool = allTools().find((t) => t.name === name);
  if (!tool) throw new Error(`unknown tool ${name}`);
  return tool.handler;
}

describe("MCP tools — connect/disconnect/breakpoints/control", () => {
  beforeEach(() => resetSessionForTests());

  it("debug_connect connects via the supplied chromeHttpBase, debug_disconnect tears down", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const connect = handler("debug_connect");
    const r1 = await connect({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    expect(r1.isError).toBeFalsy();
    expect(r1.content[0]!.text).toContain("Connected to");
    const disconnect = handler("debug_disconnect");
    const r2 = await disconnect({});
    expect(r2.isError).toBeFalsy();
    await mock.close();
  });

  it("any tool besides debug_connect returns 'Not connected' before connect", async () => {
    const r = await handler("debug_continue")({});
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Not connected/i);
  });

  it("debug_set_breakpoint, debug_list_breakpoints, debug_remove_breakpoint roundtrip", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.setBreakpointByUrl") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp1", locations: [] } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    await handler("debug_connect")({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    const set = await handler("debug_set_breakpoint")({ url: "http://x/a.js", line: 10 });
    expect(set.content[0]!.text).toContain("bp1");
    const list = await handler("debug_list_breakpoints")({});
    expect(list.content[0]!.text).toContain("bp1");
    const rm = await handler("debug_remove_breakpoint")({ breakpoint_id: "bp1" });
    expect(rm.content[0]!.text).toMatch(/Removed/);
    await handler("debug_disconnect")({});
    await mock.close();
  });
});

describe("MCP tools — inspection", () => {
  beforeEach(() => resetSessionForTests());

  it("debug_wait_for_pause + debug_get_call_stack reports paused frames", async () => {
    const mock = await startMockChrome((conn, msg) => { conn.send(JSON.stringify({ id: msg.id, result: {} })); });
    await handler("debug_connect")({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    setTimeout(() => mock.emit({ method: "Debugger.paused", params: { reason: "breakpoint", callFrames: [
      { functionName: "foo", url: "http://x/a.js", location: { scriptId: "1", lineNumber: 5, columnNumber: 0 } },
    ]}}), 20);
    const pause = await handler("debug_wait_for_pause")({ timeout_ms: 1000 });
    expect(pause.content[0]!.text).toMatch(/breakpoint/);
    const stack = await handler("debug_get_call_stack")({});
    expect(stack.content[0]!.text).toContain("foo");
    await handler("debug_disconnect")({});
    await mock.close();
  });

  it("debug_evaluate returns unwrapped result", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Runtime.evaluate") {
        conn.send(JSON.stringify({ id: msg.id, result: { result: { type: "number", value: 7 } } }));
      } else { conn.send(JSON.stringify({ id: msg.id, result: {} })); }
    });
    await handler("debug_connect")({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    const r = await handler("debug_evaluate")({ expression: "1+6" });
    expect(r.content[0]!.text).toContain("7");
    await handler("debug_disconnect")({});
    await mock.close();
  });

  it("debug_get_source by url returns source", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.getScriptSource") {
        conn.send(JSON.stringify({ id: msg.id, result: { scriptSource: "var x = 1" } }));
      } else { conn.send(JSON.stringify({ id: msg.id, result: {} })); }
    });
    await handler("debug_connect")({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "9", url: "http://x/a.js" } });
    await new Promise((r) => setTimeout(r, 20));
    const r = await handler("debug_get_source")({ url: "http://x/a.js" });
    expect(r.content[0]!.text).toContain("var x = 1");
    await handler("debug_disconnect")({});
    await mock.close();
  });

  it("registers exactly the 14 expected tools", () => {
    const names = allTools().map((t) => t.name).sort();
    expect(names).toEqual([
      "debug_connect","debug_continue","debug_disconnect","debug_evaluate",
      "debug_get_call_stack","debug_get_locals","debug_get_source","debug_list_breakpoints",
      "debug_remove_breakpoint","debug_set_breakpoint","debug_step_into","debug_step_out",
      "debug_step_over","debug_wait_for_pause",
    ]);
  });
});
