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
