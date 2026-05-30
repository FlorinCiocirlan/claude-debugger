import { describe, it, expect } from "vitest";
import { Session } from "../../src/debugger/session.js";
import { startMockChrome } from "../helpers/mockChrome.js";

describe("Session lifecycle", () => {
  it("connects, sends enable methods, and disconnects cleanly", async () => {
    const seenMethods: string[] = [];
    const mock = await startMockChrome((conn, msg) => {
      seenMethods.push(msg.method!);
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });

    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    expect(seenMethods).toEqual(expect.arrayContaining(["Debugger.enable", "Runtime.enable", "Page.enable"]));
    await s.disconnect();
    await mock.close();
  });

  it("defaults to direct CDP (no proxy) when useProxy is not set", async () => {
    const mock = await startMockChrome((conn, msg) => conn.send(JSON.stringify({ id: msg.id, result: {} })));
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    expect(s.info.useProxy).toBe(false);
    expect(s.info.proxyPort).toBe(0);
    expect(s.proxy).toBeNull();
    await s.disconnect();
    await mock.close();
  });

  it("starts the proxy on an ephemeral port when useProxy=true", async () => {
    const mock = await startMockChrome((conn, msg) => conn.send(JSON.stringify({ id: msg.id, result: {} })));
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, useProxy: true, proxyPort: 0 });
    expect(s.info.useProxy).toBe(true);
    expect(s.info.proxyPort).toBeGreaterThan(0);
    expect(s.proxy).not.toBeNull();
    await s.disconnect();
    await mock.close();
  });

  it("tracks scriptParsed events", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "42", url: "http://x/a.js" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.scriptForUrl("http://x/a.js")?.scriptId).toBe("42");
    await s.disconnect();
    await mock.close();
  });
});

describe("Session breakpoints", () => {
  it("setBreakpoint sends regex-escaped url and remembers the id", async () => {
    const seen: any[] = [];
    const mock = await startMockChrome((conn, msg) => {
      seen.push(msg);
      if (msg.method === "Debugger.setBreakpointByUrl") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp1", locations: [] } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    const bp = await s.setBreakpoint({ url: "http://x/a.js?q=1", lineNumber: 10 });
    expect(bp.breakpointId).toBe("bp1");
    const sent = seen.find((m) => m.method === "Debugger.setBreakpointByUrl");
    expect((sent.params as any).urlRegex).toBe("http://x/a\\.js\\?q=1");
    expect(s.listBreakpoints()).toEqual([{ breakpointId: "bp1", url: "http://x/a.js?q=1", lineNumber: 10, columnNumber: undefined, condition: undefined, source: "mcp" }]);
    expect(bp.locations).toEqual([]);
    await s.disconnect();
    await mock.close();
  });

  it("setBreakpoint surfaces resolved locations and broadcasts Debugger.breakpointResolved", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.setBreakpointByUrl") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp9", locations: [{ scriptId: "7", lineNumber: 12, columnNumber: 4 }] } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "7", url: "http://x/main.js" } });
    await new Promise((r) => setTimeout(r, 20));
    const heard: any[] = [];
    s.fanout.subscribe("test", (m) => heard.push(m));
    const bp = await s.setBreakpoint({ url: "http://x/main.js", lineNumber: 12 });
    expect(bp.locations).toEqual([{ scriptId: "7", lineNumber: 12, columnNumber: 4, scriptUrl: "http://x/main.js" }]);
    expect(heard.find((m) => m.method === "Debugger.breakpointResolved")?.params).toEqual({
      breakpointId: "bp9",
      location: { scriptId: "7", lineNumber: 12, columnNumber: 4 },
    });
    s.fanout.unsubscribe("test");
    await s.disconnect();
    await mock.close();
  });

  it("recordExternalBreakpointSet adds IntelliJ breakpoints to listBreakpoints with source=intellij", async () => {
    const mock = await startMockChrome((conn, msg) => conn.send(JSON.stringify({ id: msg.id, result: {} })));
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    s.recordExternalBreakpointSet(
      { id: 99, method: "Debugger.setBreakpointByUrl", params: { url: "http://x/b.js", lineNumber: 5, condition: "x>1" } },
      { id: 99, result: { breakpointId: "ij-1", locations: [] } },
    );
    expect(s.listBreakpoints()).toEqual([{ breakpointId: "ij-1", url: "http://x/b.js", lineNumber: 5, columnNumber: undefined, condition: "x>1", source: "intellij" }]);
    s.recordExternalBreakpointRemove({ id: 100, method: "Debugger.removeBreakpoint", params: { breakpointId: "ij-1" } });
    expect(s.listBreakpoints()).toEqual([]);
    await s.disconnect();
    await mock.close();
  });

  it("setBreakpoint falls back to source-map resolution and calls Debugger.setBreakpoint by Location", async () => {
    // Source map with src/a.ts as source 0; mapping AAAA places gen(0,0) → src/a.ts line 0 col 0.
    const map = { version: 3, sources: ["src/a.ts"], mappings: "AAAA" };
    const dataUri = "data:application/json;base64," + Buffer.from(JSON.stringify(map)).toString("base64");
    const seen: any[] = [];
    const mock = await startMockChrome((conn, msg) => {
      seen.push(msg);
      if (msg.method === "Debugger.setBreakpointByUrl") {
        // Simulate unresolved by-URL breakpoint (locations: []).
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp-url", locations: [] } }));
      } else if (msg.method === "Debugger.removeBreakpoint") {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === "Debugger.setBreakpoint") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp-loc", actualLocation: { scriptId: "777", lineNumber: 0, columnNumber: 0 } } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "777", url: "http://x/main.js", sourceMapURL: dataUri } });
    await new Promise((r) => setTimeout(r, 30));
    const bp = await s.setBreakpoint({ url: "src/a.ts", lineNumber: 0 });
    expect(bp.resolvedVia).toBe("sourcemap");
    expect(bp.breakpointId).toBe("bp-loc");
    expect(bp.locations[0]).toMatchObject({ scriptId: "777", lineNumber: 0, columnNumber: 0, scriptUrl: "http://x/main.js" });
    const setByLoc = seen.find((m) => m.method === "Debugger.setBreakpoint");
    expect(setByLoc.params).toEqual({ location: { scriptId: "777", lineNumber: 0, columnNumber: 0 }, condition: undefined });
    await s.disconnect();
    await mock.close();
  });

  it("defers source-map resolution and retries when a new source map loads", async () => {
    // Source map for later-loaded chunk; mapping AAAA places gen(0,0) → src/lazy.ts line 0 col 0.
    const lazyMap = { version: 3, sources: ["src/lazy.ts"], mappings: "AAAA" };
    const lazyDataUri = "data:application/json;base64," + Buffer.from(JSON.stringify(lazyMap)).toString("base64");
    const seen: any[] = [];
    const mock = await startMockChrome((conn, msg) => {
      seen.push(msg);
      if (msg.method === "Debugger.setBreakpointByUrl") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp-deferred", locations: [] } }));
      } else if (msg.method === "Debugger.removeBreakpoint") {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === "Debugger.setBreakpoint") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp-resolved", actualLocation: { scriptId: "888", lineNumber: 0, columnNumber: 0 } } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    // Set the breakpoint BEFORE the chunk's source map exists.
    const bp = await s.setBreakpoint({ url: "src/lazy.ts", lineNumber: 0 });
    expect(bp.locations).toEqual([]);
    expect(bp.breakpointId).toBe("bp-deferred");
    expect(s.listBreakpoints().map((b) => b.breakpointId)).toEqual(["bp-deferred"]);

    // Simulate the lazy chunk loading with its source map.
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "888", url: "http://x/chunk.js", sourceMapURL: lazyDataUri } });
    await new Promise((r) => setTimeout(r, 60));

    // Registry should now hold the resolved by-location id, deferred should be empty,
    // and a Debugger.setBreakpoint call should have been sent.
    expect(s.listBreakpoints().map((b) => b.breakpointId)).toEqual(["bp-resolved"]);
    expect(seen.find((m) => m.method === "Debugger.setBreakpoint")?.params).toEqual({
      location: { scriptId: "888", lineNumber: 0, columnNumber: 0 }, condition: undefined,
    });
    expect(seen.some((m) => m.method === "Debugger.removeBreakpoint" && (m.params as any).breakpointId === "bp-deferred")).toBe(true);
    await s.disconnect();
    await mock.close();
  });

  it("getSource falls back to source-map sourcesContent", async () => {
    const map = { version: 3, sources: ["src/a.ts"], sourcesContent: ["// the original TS"], mappings: "" };
    const dataUri = "data:application/json;base64," + Buffer.from(JSON.stringify(map)).toString("base64");
    const mock = await startMockChrome((conn, msg) => conn.send(JSON.stringify({ id: msg.id, result: {} })));
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "1", url: "http://x/main.js", sourceMapURL: dataUri } });
    await new Promise((r) => setTimeout(r, 30));
    const src = await s.getSource({ url: "src/a.ts" });
    expect(src).toBe("// the original TS");
    await s.disconnect();
    await mock.close();
  });

  it("removeBreakpoint clears the entry", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.setBreakpointByUrl") {
        conn.send(JSON.stringify({ id: msg.id, result: { breakpointId: "bp1", locations: [] } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    await s.setBreakpoint({ url: "http://x/a.js", lineNumber: 1 });
    await s.removeBreakpoint("bp1");
    expect(s.listBreakpoints()).toEqual([]);
    await s.disconnect();
    await mock.close();
  });
});

describe("Session control flow", () => {
  it("continue sends Debugger.resume and clears paused state", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.paused", params: { callFrames: [], reason: "other" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.isPaused()).not.toBeNull();
    await s.continue();
    mock.emit({ method: "Debugger.resumed" });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.isPaused()).toBeNull();
    await s.disconnect();
    await mock.close();
  });

  it("waitForPause resolves with the next Debugger.paused event", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    const pending = s.waitForPause(1000);
    setTimeout(() => mock.emit({ method: "Debugger.paused", params: { callFrames: [], reason: "breakpoint" } }), 20);
    const state = await pending;
    expect(state.reason).toBe("breakpoint");
    await s.disconnect();
    await mock.close();
  });

  it("waitForPause resolves immediately if already paused", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.paused", params: { callFrames: [], reason: "step" } });
    await new Promise((r) => setTimeout(r, 20));
    const state = await s.waitForPause(1000);
    expect(state.reason).toBe("step");
    await s.disconnect();
    await mock.close();
  });

  it("waitForPause rejects on timeout", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    await expect(s.waitForPause(50)).rejects.toThrow(/timeout/);
    await s.disconnect();
    await mock.close();
  });
});

describe("Session inspection", () => {
  it("getCallStack projects callFrames to a minimal shape", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({
      method: "Debugger.paused",
      params: { reason: "breakpoint", callFrames: [
        { functionName: "foo", location: { scriptId: "1", lineNumber: 10, columnNumber: 4 }, url: "http://x/a.js" },
        { functionName: "bar", location: { scriptId: "1", lineNumber: 20, columnNumber: 2 }, url: "http://x/a.js" },
      ]},
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.getCallStack()).toEqual([
      { functionName: "foo", url: "http://x/a.js", lineNumber: 10, columnNumber: 4 },
      { functionName: "bar", url: "http://x/a.js", lineNumber: 20, columnNumber: 2 },
    ]);
    await s.disconnect();
    await mock.close();
  });

  it("getLocals walks every scope in the chain", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Runtime.getProperties") {
        const oid = (msg.params as any).objectId;
        conn.send(JSON.stringify({ id: msg.id, result: { result: [{ name: `from_${oid}`, value: { type: "number", value: 1 } }] } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({
      method: "Debugger.paused",
      params: { reason: "breakpoint", callFrames: [{
        scopeChain: [
          { type: "local", object: { objectId: "scopeA" } },
          { type: "closure", object: { objectId: "scopeB" } },
        ],
      }]},
    });
    await new Promise((r) => setTimeout(r, 20));
    const locals = await s.getLocals(0);
    expect(locals.map((l) => l.name)).toEqual(expect.arrayContaining(["from_scopeA", "from_scopeB"]));
    await s.disconnect();
    await mock.close();
  });

  it("evaluate unwraps the result envelope", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Runtime.evaluate") {
        conn.send(JSON.stringify({ id: msg.id, result: { result: { type: "number", value: 42 } } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    const result = await s.evaluate("1+41");
    expect(result).toEqual({ type: "number", value: 42 });
    await s.disconnect();
    await mock.close();
  });

  it("getSource accepts url and looks up scriptId", async () => {
    const mock = await startMockChrome((conn, msg) => {
      if (msg.method === "Debugger.getScriptSource") {
        const sid = (msg.params as any).scriptId;
        conn.send(JSON.stringify({ id: msg.id, result: { scriptSource: `// src of ${sid}` } }));
      } else {
        conn.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "99", url: "http://x/a.js" } });
    await new Promise((r) => setTimeout(r, 20));
    const src = await s.getSource({ url: "http://x/a.js" });
    expect(src).toBe("// src of 99");
    await s.disconnect();
    await mock.close();
  });
});
