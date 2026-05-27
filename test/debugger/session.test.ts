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

    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
    expect(seenMethods).toEqual(expect.arrayContaining(["Debugger.enable", "Runtime.enable", "Page.enable"]));
    await s.disconnect();
    await mock.close();
  });

  it("tracks scriptParsed events", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: {} }));
    });
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
    const bp = await s.setBreakpoint({ url: "http://x/a.js?q=1", lineNumber: 10 });
    expect(bp.breakpointId).toBe("bp1");
    const sent = seen.find((m) => m.method === "Debugger.setBreakpointByUrl");
    expect((sent.params as any).urlRegex).toBe("http://x/a\\.js\\?q=1");
    expect(s.listBreakpoints()).toEqual([{ breakpointId: "bp1", url: "http://x/a.js?q=1", lineNumber: 10, columnNumber: undefined, condition: undefined }]);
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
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
    const s = await Session.connect({ chromeHttpBase: mock.httpBase, proxyPort: 0 });
    mock.emit({ method: "Debugger.scriptParsed", params: { scriptId: "99", url: "http://x/a.js" } });
    await new Promise((r) => setTimeout(r, 20));
    const src = await s.getSource({ url: "http://x/a.js" });
    expect(src).toBe("// src of 99");
    await s.disconnect();
    await mock.close();
  });
});
