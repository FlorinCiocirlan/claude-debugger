import { describe, it, expect } from "vitest";
import { ProxyServer } from "../../src/proxy/server.js";
import { Fanout } from "../../src/proxy/fanout.js";
import { Remapper } from "../../src/proxy/remapper.js";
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
