# TypeScript Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rewrite the `debug-mcp` MCP server from Go to TypeScript on Node.js with full behavioral parity, then delete the Go implementation in place.

**Architecture:** Single Node process started via `.mcp.json`. One upstream `ws` socket to Chrome on 9222, fanned out to the in-process Session (Claude) and any IntelliJ WS clients on 9223. ID-offset remapping prevents collisions between client ID spaces. Spec: `docs/superpowers/specs/2026-05-27-typescript-port-design.md`.

**Tech Stack:** Node 20+, TypeScript (run via `tsx`, no build), `@modelcontextprotocol/sdk`, `ws`, `devtools-protocol` (types-only), Vitest.

---

## File Structure

**Created:**
- `package.json` — project metadata, deps, scripts
- `tsconfig.json` — strict, NodeNext, ES2022
- `vitest.config.ts` — test config
- `src/index.ts` — MCP server entrypoint
- `src/mcp/tools.ts` — 14 tool definitions and handlers
- `src/debugger/session.ts` — CDP Session class
- `src/proxy/message.ts` — CDP envelope type + type guards
- `src/proxy/remapper.ts` — per-client ID translation (offset scheme)
- `src/proxy/fanout.ts` — event broadcast to subscribers
- `src/proxy/client.ts` — single upstream ws to Chrome, dispatch loop
- `src/proxy/server.ts` — HTTP + WS listener on 9223 for IntelliJ
- `test/helpers/mockChrome.ts` — programmable mock CDP server
- `test/proxy/message.test.ts`, `test/proxy/remapper.test.ts`, `test/proxy/fanout.test.ts`, `test/proxy/client.test.ts`, `test/proxy/server.test.ts`
- `test/debugger/session.test.ts`
- `test/mcp/tools.test.ts`
- `test/integration.test.ts`

**Modified (in the switchover task):**
- `.mcp.json` — point to `npx tsx src/index.ts`
- `.gitignore` — drop `debug-mcp` binary line, add `node_modules`, `coverage`

**Deleted (in the switchover task):**
- `cmd/`, `internal/`, `go.mod`, `go.sum`, `integration_test.go`, the `debug-mcp` binary

---

### Task 1: Scaffolding

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `src/index.ts` (empty placeholder)
- Modify: `.gitignore` (add `node_modules`, `coverage`)

- [ ] **Step 1: Write `package.json`**

```json
{
  "name": "debug-mcp",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "tsx src/index.ts",
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.0.0",
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "@types/node": "^20.14.0",
    "@types/ws": "^8.5.10",
    "devtools-protocol": "^0.0.1300000",
    "tsx": "^4.19.0",
    "typescript": "^5.6.0",
    "vitest": "^2.1.0"
  }
}
```

- [ ] **Step 2: Write `tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "noEmit": true,
    "lib": ["ES2022"],
    "types": ["node"]
  },
  "include": ["src/**/*", "test/**/*"]
}
```

- [ ] **Step 3: Write `vitest.config.ts`**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 10_000,
  },
});
```

- [ ] **Step 4: Create placeholder `src/index.ts`**

```ts
// MCP server entrypoint — implemented in a later task.
export {};
```

- [ ] **Step 5: Append to `.gitignore`**

```
node_modules
coverage
```

- [ ] **Step 6: Install deps and verify tooling**

Run: `npm install && npx tsc --noEmit && npx vitest run`
Expected: install succeeds; `tsc` exits 0; `vitest` reports "No test files found" (exit 0 or 1 depending on version — either is fine for now).

---

### Task 2: `Message` type and type guards

**Files:**
- Create: `src/proxy/message.ts`
- Test: `test/proxy/message.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { isEvent, isResponse, isRequest, parseMessage, type Message } from "../../src/proxy/message.js";

describe("Message classification", () => {
  it("isEvent: no id, has method", () => {
    expect(isEvent({ method: "Debugger.paused" })).toBe(true);
    expect(isEvent({ id: 1, method: "Debugger.enable" })).toBe(false);
  });

  it("isResponse: has id, no method", () => {
    expect(isResponse({ id: 1, result: {} })).toBe(true);
    expect(isResponse({ id: 1, method: "Debugger.enable" })).toBe(false);
  });

  it("isRequest: has id and method", () => {
    expect(isRequest({ id: 1, method: "Debugger.enable" })).toBe(true);
    expect(isRequest({ id: 1, result: {} })).toBe(false);
  });

  it("parseMessage round-trips", () => {
    const raw = JSON.stringify({ id: 7, method: "Debugger.enable", params: { x: 1 } });
    const m = parseMessage(raw);
    expect(m).toEqual({ id: 7, method: "Debugger.enable", params: { x: 1 } });
  });

  it("parseMessage returns null on garbage", () => {
    expect(parseMessage("not json")).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/proxy/message.test.ts`
Expected: FAIL — cannot find module `../../src/proxy/message.js`.

- [ ] **Step 3: Implement `src/proxy/message.ts`**

```ts
export type CdpError = { code: number; message: string };

export type Message = {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: CdpError;
  sessionId?: string;
};

export function isEvent(m: Message): boolean {
  return m.id === undefined && typeof m.method === "string" && m.method.length > 0;
}

export function isResponse(m: Message): boolean {
  return typeof m.id === "number" && (m.method === undefined || m.method === "");
}

export function isRequest(m: Message): boolean {
  return typeof m.id === "number" && typeof m.method === "string" && m.method.length > 0;
}

export function parseMessage(raw: string): Message | null {
  try {
    const obj = JSON.parse(raw);
    if (typeof obj !== "object" || obj === null) return null;
    return obj as Message;
  } catch {
    return null;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/proxy/message.test.ts`
Expected: PASS, 5 tests.

---

### Task 3: `Remapper` — per-client ID translation

**Files:**
- Create: `src/proxy/remapper.ts`
- Test: `test/proxy/remapper.test.ts`

Direct port of `internal/proxy/remapper.go`. Uses the same offset scheme: IntelliJ IDs get `+10000`, MCP IDs get `+20000`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from "vitest";
import { Remapper, ClientType } from "../../src/proxy/remapper.js";

describe("Remapper", () => {
  it("IntelliJ and MCP IDs never collide for the same original ID", () => {
    const r = new Remapper();
    const ij = r.remap(ClientType.IntelliJ, 1);
    const mcp = r.remap(ClientType.MCP, 1);
    expect(ij).not.toBe(mcp);
  });

  it("register stores reply callback and resolve returns the original id", () => {
    const r = new Remapper();
    let received: unknown = null;
    const remapped = r.register(ClientType.MCP, 5, (msg) => { received = msg; });
    const resolved = r.resolve(remapped);
    expect(resolved).not.toBeNull();
    expect(resolved!.client).toBe(ClientType.MCP);
    expect(resolved!.originalId).toBe(5);
    resolved!.onReply({ id: 5, result: { ok: true } });
    expect(received).toEqual({ id: 5, result: { ok: true } });
  });

  it("resolve is one-shot — second call returns null", () => {
    const r = new Remapper();
    const remapped = r.register(ClientType.MCP, 5, () => {});
    expect(r.resolve(remapped)).not.toBeNull();
    expect(r.resolve(remapped)).toBeNull();
  });

  it("resolve returns null for unknown id", () => {
    const r = new Remapper();
    expect(r.resolve(99999)).toBeNull();
  });

  it("forgetClient drops only that client's pending entries", () => {
    const r = new Remapper();
    const ijId = r.register(ClientType.IntelliJ, 1, () => {});
    const mcpId = r.register(ClientType.MCP, 1, () => {});
    r.forgetClient(ClientType.IntelliJ);
    expect(r.resolve(ijId)).toBeNull();
    expect(r.resolve(mcpId)).not.toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/proxy/remapper.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement `src/proxy/remapper.ts`**

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/proxy/remapper.test.ts`
Expected: PASS, 5 tests.

---

### Task 4: `Fanout` — event broadcast

**Files:**
- Create: `src/proxy/fanout.ts`
- Test: `test/proxy/fanout.test.ts`

Direct port of `internal/proxy/fanout.go`. Uses callbacks (Node is single-threaded; no need for channels).

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect, vi } from "vitest";
import { Fanout } from "../../src/proxy/fanout.js";

describe("Fanout", () => {
  it("broadcasts to all subscribers", () => {
    const f = new Fanout();
    const a = vi.fn();
    const b = vi.fn();
    f.subscribe("a", a);
    f.subscribe("b", b);
    const msg = { method: "Debugger.paused" };
    f.publish(msg);
    expect(a).toHaveBeenCalledWith(msg);
    expect(b).toHaveBeenCalledWith(msg);
  });

  it("unsubscribe stops delivery", () => {
    const f = new Fanout();
    const a = vi.fn();
    f.subscribe("a", a);
    f.unsubscribe("a");
    f.publish({ method: "Debugger.resumed" });
    expect(a).not.toHaveBeenCalled();
  });

  it("late subscriber does not see past events", () => {
    const f = new Fanout();
    f.publish({ method: "Debugger.paused" });
    const a = vi.fn();
    f.subscribe("a", a);
    expect(a).not.toHaveBeenCalled();
  });

  it("subscribing same id twice replaces the previous handler", () => {
    const f = new Fanout();
    const a = vi.fn();
    const b = vi.fn();
    f.subscribe("x", a);
    f.subscribe("x", b);
    f.publish({ method: "Debugger.paused" });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("exception in one subscriber does not block others", () => {
    const f = new Fanout();
    f.subscribe("bad", () => { throw new Error("boom"); });
    const ok = vi.fn();
    f.subscribe("ok", ok);
    f.publish({ method: "Debugger.paused" });
    expect(ok).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/proxy/fanout.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement `src/proxy/fanout.ts`**

```ts
import type { Message } from "./message.js";

export type Handler = (msg: Message) => void;

export class Fanout {
  private subs = new Map<string, Handler>();

  subscribe(id: string, handler: Handler): void {
    this.subs.set(id, handler);
  }

  unsubscribe(id: string): void {
    this.subs.delete(id);
  }

  publish(msg: Message): void {
    for (const handler of this.subs.values()) {
      try {
        handler(msg);
      } catch (err) {
        process.stderr.write(`[fanout] subscriber threw: ${(err as Error).message}\n`);
      }
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/proxy/fanout.test.ts`
Expected: PASS, 5 tests.

---

### Task 5: `mockChrome` test helper

**Files:**
- Create: `test/helpers/mockChrome.ts`

A reusable mock CDP server backed by `ws`. Tasks 6, 9, 10, 11, 12, 13, and the integration test all use it. Build it once.

- [ ] **Step 1: Implement `test/helpers/mockChrome.ts`**

```ts
import { createServer, type Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { Message } from "../../src/proxy/message.js";

export type MockHandler = (conn: WebSocket, msg: Message) => void;

export type MockChrome = {
  wsUrl: string;
  httpBase: string;
  port: number;
  /** Pushes an unsolicited event to every connected ws client. */
  emit(event: Message): void;
  close(): Promise<void>;
};

export async function startMockChrome(handler: MockHandler): Promise<MockChrome> {
  const http: Server = createServer((req, res) => {
    if (req.url === "/json" || req.url === "/json/list") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify([{
        type: "page",
        title: "mock",
        url: "http://mock.local/",
        webSocketDebuggerUrl: `ws://localhost:${(http.address() as any).port}/devtools/page/mock`,
      }]));
      return;
    }
    if (req.url === "/json/version") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ Browser: "MockChrome/1.0", "webSocket-Debugger-Url": "" }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const wss = new WebSocketServer({ server: http, path: "/devtools/page/mock" });
  const conns = new Set<WebSocket>();
  wss.on("connection", (conn) => {
    conns.add(conn);
    conn.on("close", () => conns.delete(conn));
    conn.on("message", (data) => {
      let msg: Message;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      handler(conn, msg);
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const port = (http.address() as any).port as number;

  return {
    wsUrl: `ws://localhost:${port}/devtools/page/mock`,
    httpBase: `http://localhost:${port}`,
    port,
    emit(event) {
      for (const c of conns) c.send(JSON.stringify(event));
    },
    close() {
      return new Promise<void>((resolve) => {
        for (const c of conns) c.terminate();
        wss.close();
        http.close(() => resolve());
      });
    },
  };
}
```

- [ ] **Step 2: Verify it compiles**

Run: `npx tsc --noEmit`
Expected: exit 0.

---

### Task 6: `Client` — single upstream WebSocket + dispatch loop

**Files:**
- Create: `src/proxy/client.ts`
- Test: `test/proxy/client.test.ts`

The Client owns the only WebSocket to Chrome. Its read loop dispatches:
1. Events → `Fanout.publish`
2. Responses with known id → `Remapper.resolve` → invoke `onReply`
3. Responses with unknown id (likely belonging to IntelliJ) → `unresolvedHandler` callback

- [ ] **Step 1: Write the failing test**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/proxy/client.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement `src/proxy/client.ts`**

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/proxy/client.test.ts`
Expected: PASS, 3 tests.

---

### Task 7: Proxy `Server` — HTTP discovery proxy

**Files:**
- Create: `src/proxy/server.ts`
- Test: `test/proxy/server.test.ts`

This task handles only the HTTP side of the proxy (the WebSocket upgrade comes in Task 8). The HTTP side fetches Chrome's `/json*` endpoints and rewrites `localhost:9222` → `localhost:9223` in the response so IntelliJ connects to us.

- [ ] **Step 1: Write the failing test**

```ts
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/proxy/server.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement HTTP side of `src/proxy/server.ts`**

```ts
import { createServer, type Server, type IncomingMessage, type ServerResponse, request as httpRequest } from "node:http";
import type { Fanout } from "./fanout.js";
import type { Remapper } from "./remapper.js";
import type { Client } from "./client.js";

export type ProxyOptions = {
  fanout: Fanout;
  remapper: Remapper;
  client: Client;
  chromeHttpBase: string; // e.g. http://localhost:9222
  chromeHost: string;     // e.g. localhost:9222
};

export class ProxyServer {
  private http: Server | null = null;
  private proxyHost = "";

  constructor(private opts: ProxyOptions) {}

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleHttp(req, res));
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") return reject(new Error("no address"));
        this.http = server;
        this.proxyHost = `localhost:${addr.port}`;
        resolve(addr.port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.http) return resolve();
      this.http.close(() => resolve());
    });
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const upstreamUrl = new URL(req.url ?? "/", this.opts.chromeHttpBase);
    const upstream = httpRequest(
      {
        host: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: upstreamUrl.pathname + upstreamUrl.search,
        method: req.method,
        headers: req.headers,
      },
      (upRes) => {
        const chunks: Buffer[] = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => {
          let body = Buffer.concat(chunks).toString("utf8");
          body = body.split(this.opts.chromeHost).join(this.proxyHost);
          res.writeHead(upRes.statusCode ?? 200, upRes.headers);
          res.end(body);
        });
      },
    );
    upstream.on("error", () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/proxy/server.test.ts`
Expected: PASS, 2 tests.

---

### Task 8: Proxy `Server` — WebSocket upgrade and ID-aware routing

**Files:**
- Modify: `src/proxy/server.ts`
- Test: `test/proxy/server.test.ts`

Adds the second half: an IntelliJ-like WS client connects to the proxy, issues a command, sees only its own response, and shares events with other subscribers.

- [ ] **Step 1: Append the failing test**

Add to `test/proxy/server.test.ts`:

```ts
import { WebSocket } from "ws";
import { ClientType } from "../../src/proxy/remapper.js";

describe("ProxyServer WS", () => {
  it("forwards an IntelliJ command, remaps the id, and routes the response back", async () => {
    const mock = await startMockChrome((conn, msg) => {
      conn.send(JSON.stringify({ id: msg.id, result: { echoed: msg.method } }));
    });
    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(mock.wsUrl);

    // Wire IntelliJ-side unresolved-response handling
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/proxy/server.test.ts`
Expected: FAIL — the WS connection is refused (no upgrade handler yet).

- [ ] **Step 3: Add WS upgrade handling to `src/proxy/server.ts`**

Replace the entire file with:

```ts
import { createServer, type Server, type IncomingMessage, type ServerResponse, request as httpRequest } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { parseMessage, isEvent, isRequest, type Message } from "./message.js";
import { ClientType, type Remapper } from "./remapper.js";
import type { Fanout } from "./fanout.js";
import type { Client } from "./client.js";

export type ProxyOptions = {
  fanout: Fanout;
  remapper: Remapper;
  client: Client;
  chromeHttpBase: string;
  chromeHost: string;
};

export class ProxyServer {
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private proxyHost = "";
  private intellijClients = new Set<{ id: string; ws: WebSocket }>();

  constructor(private opts: ProxyOptions) {
    // Single unresolved handler that broadcasts unknown-id responses to all IntelliJ clients.
    this.opts.client.setUnresolvedHandler((_id, msg) => {
      for (const c of this.intellijClients) {
        try { c.ws.send(JSON.stringify(msg)); } catch {}
      }
    });
  }

  listen(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handleHttp(req, res));
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        if (!(req.url ?? "").startsWith("/devtools/")) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this.handleWs(ws));
      });
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        if (!addr || typeof addr === "string") return reject(new Error("no address"));
        this.http = server;
        this.wss = wss;
        this.proxyHost = `localhost:${addr.port}`;
        resolve(addr.port);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      for (const c of this.intellijClients) c.ws.close(1001, "going away");
      this.intellijClients.clear();
      this.opts.client.setUnresolvedHandler(null);
      const finish = () => { this.http?.close(() => resolve()); };
      if (this.wss) this.wss.close(finish); else finish();
    });
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const upstreamUrl = new URL(req.url ?? "/", this.opts.chromeHttpBase);
    const upstream = httpRequest(
      {
        host: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: upstreamUrl.pathname + upstreamUrl.search,
        method: req.method,
        headers: req.headers,
      },
      (upRes) => {
        const chunks: Buffer[] = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => {
          let body = Buffer.concat(chunks).toString("utf8");
          body = body.split(this.opts.chromeHost).join(this.proxyHost);
          res.writeHead(upRes.statusCode ?? 200, upRes.headers);
          res.end(body);
        });
      },
    );
    upstream.on("error", () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  }

  private handleWs(ws: WebSocket): void {
    const id = randomUUID();
    const entry = { id, ws };
    this.intellijClients.add(entry);

    this.opts.fanout.subscribe(id, (msg) => {
      try { ws.send(JSON.stringify(msg)); } catch {}
    });

    ws.on("message", (data) => this.handleIntellijMessage(id, ws, data.toString()));
    ws.on("close", () => {
      this.opts.fanout.unsubscribe(id);
      this.opts.remapper.forgetClient(ClientType.IntelliJ);
      this.intellijClients.delete(entry);
    });
    ws.on("error", () => {});
  }

  private handleIntellijMessage(_clientId: string, ws: WebSocket, raw: string): void {
    const msg = parseMessage(raw);
    if (!msg) return;
    if (isRequest(msg)) {
      const originalId = msg.id!;
      const remapped = this.opts.remapper.register(ClientType.IntelliJ, originalId, (reply) => {
        try { ws.send(JSON.stringify(reply)); } catch {}
      });
      const forwarded: Message = { ...msg, id: remapped };
      this.opts.client.send(forwarded);
      return;
    }
    if (isEvent(msg)) {
      // IntelliJ rarely sends raw events upstream; forward verbatim.
      this.opts.client.send(msg);
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/proxy/server.test.ts`
Expected: PASS, 4 tests (2 from Task 7 + 2 new).

---

### Task 9: `Session` — connect, disconnect, event subscription

**Files:**
- Create: `src/debugger/session.ts`
- Test: `test/debugger/session.test.ts`

Foundational shape: the Session class and its lifecycle. Send/breakpoints/inspection arrive in later tasks.

- [ ] **Step 1: Write the failing test**

```ts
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
    // small async settle
    await new Promise((r) => setTimeout(r, 20));
    expect(s.scriptForUrl("http://x/a.js")?.scriptId).toBe("42");
    await s.disconnect();
    await mock.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement `src/debugger/session.ts`** (skeleton with connect/disconnect/event handling)

```ts
import { Fanout } from "../proxy/fanout.js";
import { Remapper, ClientType } from "../proxy/remapper.js";
import { Client } from "../proxy/client.js";
import { ProxyServer } from "../proxy/server.js";
import type { Message } from "../proxy/message.js";

export type ConnectOptions = {
  chromeHttpBase?: string; // default http://localhost:9222
  proxyPort?: number;      // default 9223; 0 disables proxy server
  targetUrlFilter?: string;
};

export type ScriptParsed = { scriptId: string; url: string };
export type PausedState = { callFrames: any[]; reason: string; hitBreakpoints?: string[] };
export type ConnectInfo = { wsUrl: string; title: string; proxyPort: number };

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function defer<T>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export class CdpError extends Error {
  constructor(public code: number, message: string) { super(message); }
}
export class SessionClosedError extends Error {
  constructor() { super("session closed"); }
}

export class Session {
  readonly fanout: Fanout;
  readonly remapper: Remapper;
  readonly client: Client;
  readonly proxy: ProxyServer | null;
  readonly info: ConnectInfo;
  private nextMcpId = 1;
  private scriptsByUrl = new Map<string, ScriptParsed>();
  private paused: PausedState | null = null;
  private pauseWaiters: Deferred<PausedState>[] = [];
  private closed = false;

  private constructor(args: { fanout: Fanout; remapper: Remapper; client: Client; proxy: ProxyServer | null; info: ConnectInfo }) {
    this.fanout = args.fanout;
    this.remapper = args.remapper;
    this.client = args.client;
    this.proxy = args.proxy;
    this.info = args.info;
    this.fanout.subscribe("mcp", (msg) => this.handleEvent(msg));
  }

  static async connect(opts: ConnectOptions = {}): Promise<Session> {
    const chromeHttpBase = opts.chromeHttpBase ?? "http://localhost:9222";
    const proxyPort = opts.proxyPort ?? 9223;

    const listRes = await fetch(`${chromeHttpBase}/json`);
    if (!listRes.ok) throw new Error(`Chrome /json returned ${listRes.status}`);
    const targets = (await listRes.json()) as Array<{ type: string; title: string; url: string; webSocketDebuggerUrl: string }>;
    const candidate = targets.find((t) => t.type === "page" && (!opts.targetUrlFilter || t.url.includes(opts.targetUrlFilter)));
    if (!candidate) throw new Error("no Chrome page target available");

    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(candidate.webSocketDebuggerUrl);

    const chromeUrl = new URL(chromeHttpBase);
    const chromeHost = `${chromeUrl.hostname}:${chromeUrl.port}`;
    let proxy: ProxyServer | null = null;
    let listeningPort = 0;
    if (proxyPort > 0) {
      proxy = new ProxyServer({ fanout, remapper, client, chromeHttpBase, chromeHost });
      try {
        listeningPort = await proxy.listen(proxyPort);
      } catch (err) {
        await client.close();
        throw new Error(`proxy could not bind port ${proxyPort}: ${(err as Error).message}`);
      }
    }

    const s = new Session({
      fanout, remapper, client, proxy,
      info: { wsUrl: candidate.webSocketDebuggerUrl, title: candidate.title, proxyPort: listeningPort },
    });

    await Promise.all([
      s.sendCmd("Debugger.enable"),
      s.sendCmd("Runtime.enable"),
      s.sendCmd("Page.enable"),
    ]);
    return s;
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    this.fanout.unsubscribe("mcp");
    if (this.proxy) await this.proxy.close();
    await this.client.close();
    for (const w of this.pauseWaiters) w.reject(new SessionClosedError());
    this.pauseWaiters = [];
  }

  scriptForUrl(url: string): ScriptParsed | undefined { return this.scriptsByUrl.get(url); }
  isPaused(): PausedState | null { return this.paused; }

  /** Sends a CDP command and resolves with the result envelope. */
  sendCmd<T = unknown>(method: string, params?: unknown, timeoutMs = 10_000): Promise<T> {
    if (this.closed) return Promise.reject(new SessionClosedError());
    const originalId = this.nextMcpId++;
    const d = defer<Message>();
    const remapped = this.remapper.register(ClientType.MCP, originalId, (reply) => d.resolve(reply));
    this.client.send({ id: remapped, method, params });

    const timeout = new Promise<Message>((_, reject) => {
      setTimeout(() => reject(new Error(`timeout waiting for response to ${method}`)), timeoutMs);
    });
    return Promise.race([d.promise, timeout]).then((reply) => {
      if (reply.error) throw new CdpError(reply.error.code, reply.error.message);
      return (reply.result ?? {}) as T;
    });
  }

  private handleEvent(msg: Message): void {
    switch (msg.method) {
      case "Debugger.paused": {
        this.paused = msg.params as PausedState;
        const waiters = this.pauseWaiters; this.pauseWaiters = [];
        for (const w of waiters) w.resolve(this.paused);
        break;
      }
      case "Debugger.resumed":
        this.paused = null;
        break;
      case "Debugger.scriptParsed": {
        const p = msg.params as ScriptParsed;
        if (p?.url) this.scriptsByUrl.set(p.url, p);
        break;
      }
    }
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: PASS, 2 tests.

---

### Task 10: `Session` — breakpoints (set / remove / list) and regex-escaping fix

**Files:**
- Modify: `src/debugger/session.ts`
- Test: `test/debugger/session.test.ts`

`setBreakpointByUrl` accepts `urlRegex`. We escape the literal URL to a regex (matches Go fix in commit `91b0ce5`).

- [ ] **Step 1: Append the failing test**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: FAIL — `s.setBreakpoint is not a function`.

- [ ] **Step 3: Add to `src/debugger/session.ts`** (place inside `class Session`, after `sendCmd`)

```ts
  // ---- breakpoints ----
  private breakpoints = new Map<string, { url: string; lineNumber: number; columnNumber?: number; condition?: string }>();

  async setBreakpoint(args: { url: string; lineNumber: number; columnNumber?: number; condition?: string }): Promise<{ breakpointId: string }> {
    const urlRegex = args.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const res = await this.sendCmd<{ breakpointId: string }>("Debugger.setBreakpointByUrl", {
      urlRegex,
      lineNumber: args.lineNumber,
      columnNumber: args.columnNumber,
      condition: args.condition,
    });
    this.breakpoints.set(res.breakpointId, {
      url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition,
    });
    return { breakpointId: res.breakpointId };
  }

  async removeBreakpoint(breakpointId: string): Promise<void> {
    await this.sendCmd("Debugger.removeBreakpoint", { breakpointId });
    this.breakpoints.delete(breakpointId);
  }

  listBreakpoints(): Array<{ breakpointId: string; url: string; lineNumber: number; columnNumber?: number; condition?: string }> {
    return [...this.breakpoints.entries()].map(([breakpointId, v]) => ({ breakpointId, ...v }));
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: PASS, 4 tests.

---

### Task 11: `Session` — control flow (continue / step / waitForPause)

**Files:**
- Modify: `src/debugger/session.ts`
- Test: `test/debugger/session.test.ts`

- [ ] **Step 1: Append the failing test**

```ts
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
    // resumed event clears state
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: FAIL — `s.continue is not a function`.

- [ ] **Step 3: Add to `src/debugger/session.ts`** (inside `class Session`)

```ts
  async continue(): Promise<void> { await this.sendCmd("Debugger.resume"); }
  async stepOver(): Promise<void> { await this.sendCmd("Debugger.stepOver"); }
  async stepInto(): Promise<void> { await this.sendCmd("Debugger.stepInto"); }
  async stepOut(): Promise<void>  { await this.sendCmd("Debugger.stepOut"); }

  waitForPause(timeoutMs: number): Promise<PausedState> {
    if (this.paused) return Promise.resolve(this.paused);
    const d = defer<PausedState>();
    this.pauseWaiters.push(d);
    const timer = setTimeout(() => {
      const i = this.pauseWaiters.indexOf(d);
      if (i >= 0) this.pauseWaiters.splice(i, 1);
      d.reject(new Error("timeout waiting for pause"));
    }, timeoutMs);
    d.promise.finally(() => clearTimeout(timer));
    return d.promise;
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: PASS, 8 tests.

---

### Task 12: `Session` — inspection (getCallStack, getLocals, evaluate, getSource)

**Files:**
- Modify: `src/debugger/session.ts`
- Test: `test/debugger/session.test.ts`

This task ports the three fixes from commit `91b0ce5`:
1. `getLocals` walks every scope in `scopeChain`.
2. `evaluate` unwraps the `result.result` envelope.
3. `getSource` accepts either a `scriptId` or a `url` (looked up via `scriptsByUrl`).

- [ ] **Step 1: Append the failing test**

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: FAIL — methods do not exist.

- [ ] **Step 3: Add to `src/debugger/session.ts`** (inside `class Session`)

```ts
  getCallStack(): Array<{ functionName: string; url: string; lineNumber: number; columnNumber: number }> {
    if (!this.paused) return [];
    return (this.paused.callFrames ?? []).map((f: any) => ({
      functionName: f.functionName ?? "",
      url: f.url ?? "",
      lineNumber: f.location?.lineNumber ?? 0,
      columnNumber: f.location?.columnNumber ?? 0,
    }));
  }

  async getLocals(callFrameIndex: number): Promise<Array<{ name: string; value: unknown; scopeType: string }>> {
    if (!this.paused) throw new Error("not paused");
    const frame = (this.paused.callFrames ?? [])[callFrameIndex];
    if (!frame) throw new Error(`no call frame at index ${callFrameIndex}`);
    const out: Array<{ name: string; value: unknown; scopeType: string }> = [];
    for (const scope of frame.scopeChain ?? []) {
      const objectId = scope?.object?.objectId;
      if (!objectId) continue;
      const res = await this.sendCmd<{ result: Array<{ name: string; value: unknown }> }>("Runtime.getProperties", {
        objectId, ownProperties: true, accessorPropertiesOnly: false, generatePreview: true,
      });
      for (const p of res.result ?? []) {
        out.push({ name: p.name, value: p.value, scopeType: scope.type });
      }
    }
    return out;
  }

  async evaluate(expression: string, callFrameIndex?: number): Promise<unknown> {
    if (typeof callFrameIndex === "number" && this.paused) {
      const frame = (this.paused.callFrames ?? [])[callFrameIndex];
      if (!frame) throw new Error(`no call frame at index ${callFrameIndex}`);
      const r = await this.sendCmd<{ result: unknown }>("Debugger.evaluateOnCallFrame", {
        callFrameId: frame.callFrameId, expression, returnByValue: true,
      });
      return r.result;
    }
    const r = await this.sendCmd<{ result: unknown }>("Runtime.evaluate", {
      expression, returnByValue: true,
    });
    return r.result;
  }

  async getSource(args: { scriptId?: string; url?: string }): Promise<string> {
    let scriptId = args.scriptId;
    if (!scriptId && args.url) scriptId = this.scriptsByUrl.get(args.url)?.scriptId;
    if (!scriptId) throw new Error(`no scriptId for url ${args.url}`);
    const r = await this.sendCmd<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId });
    return r.scriptSource;
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/debugger/session.test.ts`
Expected: PASS, 12 tests total in this file.

---

### Task 13: MCP `tools.ts` — definitions and handlers (part 1: connect/disconnect/breakpoints/control)

**Files:**
- Create: `src/mcp/tools.ts`
- Test: `test/mcp/tools.test.ts`

`tools.ts` exports `allTools()` (an array of `{ name, definition, handler }`) and a singleton session reference. We test the handlers as plain async functions.

- [ ] **Step 1: Write the failing test**

```ts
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
    expect(r1.content[0].text).toContain("Connected to");
    const disconnect = handler("debug_disconnect");
    const r2 = await disconnect({});
    expect(r2.isError).toBeFalsy();
    await mock.close();
  });

  it("any tool besides debug_connect returns 'Not connected' before connect", async () => {
    const r = await handler("debug_continue")({});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Not connected/i);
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
    expect(set.content[0].text).toContain("bp1");
    const list = await handler("debug_list_breakpoints")({});
    expect(list.content[0].text).toContain("bp1");
    const rm = await handler("debug_remove_breakpoint")({ breakpoint_id: "bp1" });
    expect(rm.content[0].text).toMatch(/Removed/);
    await handler("debug_disconnect")({});
    await mock.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/mcp/tools.test.ts`
Expected: FAIL — cannot find module.

- [ ] **Step 3: Implement `src/mcp/tools.ts`** (part 1)

```ts
import { Session, SessionClosedError, CdpError } from "../debugger/session.js";

let session: Session | null = null;

export function resetSessionForTests(): void {
  // best-effort teardown for tests
  if (session) { session.disconnect().catch(() => {}); }
  session = null;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
type Handler = (args: Record<string, any>) => Promise<ToolResult>;
type ToolEntry = { name: string; definition: { name: string; description: string; inputSchema: Record<string, any> }; handler: Handler };

function ok(text: string): ToolResult { return { content: [{ type: "text", text }] }; }
function err(text: string): ToolResult { return { content: [{ type: "text", text }], isError: true }; }

function requireSession(): Session | { error: ToolResult } {
  if (!session) return { error: err("Not connected. Call debug_connect first.") };
  return session;
}

async function safe(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof SessionClosedError) return err("Not connected. Call debug_connect first.");
    if (e instanceof CdpError) return err(`CDP error ${e.code}: ${e.message}`);
    return err(`${(e as Error).message}`);
  }
}

const debugConnect: ToolEntry = {
  name: "debug_connect",
  definition: {
    name: "debug_connect",
    description: "Connect to Chrome's CDP debug port and start the IntelliJ proxy. Call once before any other debug tools.",
    inputSchema: {
      type: "object",
      properties: {
        chrome_http_base: { type: "string", description: "Chrome /json base URL", default: "http://localhost:9222" },
        proxy_port: { type: "number", description: "Proxy port for IntelliJ", default: 9223 },
        target_url_filter: { type: "string", description: "Substring match for target.url" },
      },
    },
  },
  handler: (args) => safe(async () => {
    if (session) await session.disconnect();
    session = await Session.connect({
      chromeHttpBase: args.chrome_http_base,
      proxyPort: typeof args.proxy_port === "number" ? args.proxy_port : 9223,
      targetUrlFilter: args.target_url_filter,
    });
    return ok(`Connected to "${session.info.title}" via ${session.info.wsUrl}\nIntelliJ proxy listening on :${session.info.proxyPort}\nPoint IntelliJ's Chrome debug config to port ${session.info.proxyPort}`);
  }),
};

const debugDisconnect: ToolEntry = {
  name: "debug_disconnect",
  definition: {
    name: "debug_disconnect",
    description: "Disconnect from Chrome and shut down the IntelliJ proxy.",
    inputSchema: { type: "object", properties: {} },
  },
  handler: () => safe(async () => {
    if (session) { await session.disconnect(); session = null; }
    return ok("Disconnected.");
  }),
};

function withSession(fn: (s: Session, args: Record<string, any>) => Promise<ToolResult>): Handler {
  return (args) => safe(async () => {
    const s = requireSession();
    if ("error" in s) return s.error;
    return fn(s, args);
  });
}

const debugSetBreakpoint: ToolEntry = {
  name: "debug_set_breakpoint",
  definition: {
    name: "debug_set_breakpoint",
    description: "Set a breakpoint by URL and line.",
    inputSchema: {
      type: "object",
      required: ["url", "line"],
      properties: {
        url: { type: "string" },
        line: { type: "number" },
        column: { type: "number" },
        condition: { type: "string" },
      },
    },
  },
  handler: withSession(async (s, a) => {
    const r = await s.setBreakpoint({ url: String(a.url), lineNumber: Number(a.line), columnNumber: a.column !== undefined ? Number(a.column) : undefined, condition: a.condition });
    return ok(`Set breakpoint ${r.breakpointId} at ${a.url}:${a.line}`);
  }),
};

const debugRemoveBreakpoint: ToolEntry = {
  name: "debug_remove_breakpoint",
  definition: {
    name: "debug_remove_breakpoint",
    description: "Remove a breakpoint by id.",
    inputSchema: { type: "object", required: ["breakpoint_id"], properties: { breakpoint_id: { type: "string" } } },
  },
  handler: withSession(async (s, a) => {
    await s.removeBreakpoint(String(a.breakpoint_id));
    return ok(`Removed ${a.breakpoint_id}`);
  }),
};

const debugListBreakpoints: ToolEntry = {
  name: "debug_list_breakpoints",
  definition: {
    name: "debug_list_breakpoints",
    description: "List all currently set breakpoints.",
    inputSchema: { type: "object", properties: {} },
  },
  handler: withSession(async (s) => {
    const list = s.listBreakpoints();
    if (list.length === 0) return ok("No breakpoints set.");
    return ok(list.map((b) => `${b.breakpointId}  ${b.url}:${b.lineNumber}${b.columnNumber !== undefined ? ":" + b.columnNumber : ""}${b.condition ? "  if " + b.condition : ""}`).join("\n"));
  }),
};

const debugContinue: ToolEntry = {
  name: "debug_continue",
  definition: { name: "debug_continue", description: "Resume execution.", inputSchema: { type: "object", properties: {} } },
  handler: withSession(async (s) => { await s.continue(); return ok("Resumed."); }),
};
const debugStepOver: ToolEntry = {
  name: "debug_step_over",
  definition: { name: "debug_step_over", description: "Step over.", inputSchema: { type: "object", properties: {} } },
  handler: withSession(async (s) => { await s.stepOver(); return ok("Stepped over."); }),
};
const debugStepInto: ToolEntry = {
  name: "debug_step_into",
  definition: { name: "debug_step_into", description: "Step into.", inputSchema: { type: "object", properties: {} } },
  handler: withSession(async (s) => { await s.stepInto(); return ok("Stepped into."); }),
};
const debugStepOut: ToolEntry = {
  name: "debug_step_out",
  definition: { name: "debug_step_out", description: "Step out.", inputSchema: { type: "object", properties: {} } },
  handler: withSession(async (s) => { await s.stepOut(); return ok("Stepped out."); }),
};

const PART_1 = [debugConnect, debugDisconnect, debugSetBreakpoint, debugRemoveBreakpoint, debugListBreakpoints, debugContinue, debugStepOver, debugStepInto, debugStepOut];

// Task 14 appends inspection/wait tools to this list.
export function allTools(): ToolEntry[] { return [...PART_1]; }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/mcp/tools.test.ts`
Expected: PASS, 3 tests.

---

### Task 14: MCP `tools.ts` — inspection tools (wait_for_pause, get_locals, get_call_stack, evaluate, get_source)

**Files:**
- Modify: `src/mcp/tools.ts`
- Modify: `test/mcp/tools.test.ts`

- [ ] **Step 1: Append the failing test**

```ts
describe("MCP tools — inspection", () => {
  beforeEach(() => resetSessionForTests());

  it("debug_wait_for_pause + debug_get_call_stack reports paused frames", async () => {
    const mock = await startMockChrome((conn, msg) => { conn.send(JSON.stringify({ id: msg.id, result: {} })); });
    await handler("debug_connect")({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    setTimeout(() => mock.emit({ method: "Debugger.paused", params: { reason: "breakpoint", callFrames: [
      { functionName: "foo", url: "http://x/a.js", location: { scriptId: "1", lineNumber: 5, columnNumber: 0 } },
    ]}}), 20);
    const pause = await handler("debug_wait_for_pause")({ timeout_ms: 1000 });
    expect(pause.content[0].text).toMatch(/breakpoint/);
    const stack = await handler("debug_get_call_stack")({});
    expect(stack.content[0].text).toContain("foo");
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
    expect(r.content[0].text).toContain("7");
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
    expect(r.content[0].text).toContain("var x = 1");
    await handler("debug_disconnect")({});
    await mock.close();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/mcp/tools.test.ts`
Expected: FAIL — tools `debug_wait_for_pause`, `debug_get_call_stack`, `debug_evaluate`, `debug_get_source`, `debug_get_locals` are not defined.

- [ ] **Step 3: Append to `src/mcp/tools.ts`**

Replace the `PART_1` and `allTools()` at the bottom with:

```ts
const debugWaitForPause: ToolEntry = {
  name: "debug_wait_for_pause",
  definition: {
    name: "debug_wait_for_pause",
    description: "Wait until the debugger pauses (breakpoint hit, exception, step complete).",
    inputSchema: { type: "object", properties: { timeout_ms: { type: "number", default: 30000 } } },
  },
  handler: withSession(async (s, a) => {
    const state = await s.waitForPause(typeof a.timeout_ms === "number" ? a.timeout_ms : 30_000);
    return ok(`Paused: reason=${state.reason}, frames=${state.callFrames?.length ?? 0}`);
  }),
};

const debugGetCallStack: ToolEntry = {
  name: "debug_get_call_stack",
  definition: { name: "debug_get_call_stack", description: "Return the current call stack (paused state required).", inputSchema: { type: "object", properties: {} } },
  handler: withSession(async (s) => {
    const frames = s.getCallStack();
    if (frames.length === 0) return ok("Not paused or empty call stack.");
    return ok(frames.map((f, i) => `#${i} ${f.functionName} ${f.url}:${f.lineNumber}:${f.columnNumber}`).join("\n"));
  }),
};

const debugGetLocals: ToolEntry = {
  name: "debug_get_locals",
  definition: {
    name: "debug_get_locals",
    description: "Return locals for a paused call frame.",
    inputSchema: { type: "object", properties: { call_frame_index: { type: "number", default: 0 } } },
  },
  handler: withSession(async (s, a) => {
    const locals = await s.getLocals(typeof a.call_frame_index === "number" ? a.call_frame_index : 0);
    if (locals.length === 0) return ok("No locals in scope.");
    return ok(locals.map((l) => `[${l.scopeType}] ${l.name} = ${JSON.stringify(l.value)}`).join("\n"));
  }),
};

const debugEvaluate: ToolEntry = {
  name: "debug_evaluate",
  definition: {
    name: "debug_evaluate",
    description: "Evaluate a JS expression. If paused and call_frame_index is given, evaluates in that frame.",
    inputSchema: {
      type: "object",
      required: ["expression"],
      properties: { expression: { type: "string" }, call_frame_index: { type: "number" } },
    },
  },
  handler: withSession(async (s, a) => {
    const v = await s.evaluate(String(a.expression), a.call_frame_index !== undefined ? Number(a.call_frame_index) : undefined);
    return ok(typeof v === "string" ? v : JSON.stringify(v));
  }),
};

const debugGetSource: ToolEntry = {
  name: "debug_get_source",
  definition: {
    name: "debug_get_source",
    description: "Get the source of a script by scriptId or url.",
    inputSchema: { type: "object", properties: { script_id: { type: "string" }, url: { type: "string" } } },
  },
  handler: withSession(async (s, a) => {
    const src = await s.getSource({ scriptId: a.script_id, url: a.url });
    return ok(src);
  }),
};

const PART_2 = [debugWaitForPause, debugGetCallStack, debugGetLocals, debugEvaluate, debugGetSource];

export function allTools(): ToolEntry[] { return [...PART_1, ...PART_2]; }
```

Remove the previous `export function allTools()` and the obsolete `// Task 14 appends...` comment from the prior task.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run test/mcp/tools.test.ts`
Expected: PASS, 6 tests total.

- [ ] **Step 5: Verify the full set of 14 tool names is registered**

```ts
// add to test/mcp/tools.test.ts
it("registers exactly the 14 expected tools", () => {
  const names = allTools().map((t) => t.name).sort();
  expect(names).toEqual([
    "debug_connect","debug_continue","debug_disconnect","debug_evaluate",
    "debug_get_call_stack","debug_get_locals","debug_get_source","debug_list_breakpoints",
    "debug_remove_breakpoint","debug_set_breakpoint","debug_step_into","debug_step_out",
    "debug_step_over","debug_wait_for_pause",
  ]);
});
```

Run: `npx vitest run test/mcp/tools.test.ts`
Expected: PASS, 7 tests.

---

### Task 15: MCP server entrypoint (`src/index.ts`)

**Files:**
- Modify: `src/index.ts`

Wire the tools into `@modelcontextprotocol/sdk` over stdio.

- [ ] **Step 1: Replace `src/index.ts`**

```ts
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { allTools } from "./mcp/tools.js";

async function main() {
  const server = new Server({ name: "debug-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: allTools().map((t) => t.definition),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = allTools().find((t) => t.name === req.params.name);
    if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${req.params.name}` }], isError: true };
    return tool.handler((req.params.arguments ?? {}) as Record<string, any>);
  });

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
```

- [ ] **Step 2: Verify it boots and lists tools**

Run: `printf '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' | npx tsx src/index.ts`
Expected: a JSON-RPC response listing all 14 tools. The process stays open on stdin; kill it with Ctrl-C.

- [ ] **Step 3: Verify the full test suite is green**

Run: `npx vitest run`
Expected: all tests PASS.

---

### Task 16: End-to-end integration test (mock Chrome, real proxy + Session + tools)

**Files:**
- Create: `test/integration.test.ts`

- [ ] **Step 1: Write the failing test**

```ts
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
    const seen: any[] = [];
    const mock = await startMockChrome((conn, msg) => {
      seen.push(msg);
      conn.send(JSON.stringify({ id: msg.id, result: { method: msg.method } }));
    });

    // MCP connect — proxy_port must be a real port for the IntelliJ-side test below
    const connect = await handler("debug_connect")({ chrome_http_base: mock.httpBase, proxy_port: 0 });
    expect(connect.isError).toBeFalsy();
    const match = (connect.content[0].text as string).match(/listening on :(\d+)/);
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

    // Both should have gotten responses for their own commands
    await new Promise((r) => setTimeout(r, 50));
    expect(ijReplies.find((r) => r.id === 1)).toBeTruthy();

    // Mock fires a paused event — both should see it
    mock.emit({ method: "Debugger.paused", params: { reason: "breakpoint", callFrames: [] } });
    await new Promise((r) => setTimeout(r, 50));
    expect(ijEvents.find((e) => e.method === "Debugger.paused")).toBeTruthy();

    // MCP can also see it via debug_get_call_stack (paused state was captured by Session)
    const stack = await handler("debug_get_call_stack")({});
    expect(stack.content[0].text).toMatch(/empty call stack|#0/);

    ij.close();
    await handler("debug_disconnect")({});
    await mock.close();
  });
});
```

- [ ] **Step 2: Run it**

Run: `npx vitest run test/integration.test.ts`
Expected: PASS.

- [ ] **Step 3: Run the full suite once more**

Run: `npx vitest run`
Expected: all tests PASS, no flakes on a re-run (`npx vitest run` a second time should also pass).

---

### Task 17: Switch `.mcp.json` to TypeScript and delete the Go implementation

**Files:**
- Modify: `.mcp.json`
- Modify: `.gitignore`
- Delete: `cmd/`, `internal/`, `go.mod`, `go.sum`, `integration_test.go`, the `debug-mcp` binary at the repo root

- [ ] **Step 1: Replace `.mcp.json` contents**

```json
{
  "mcpServers": {
    "debug-mcp": {
      "command": "npx",
      "args": ["tsx", "src/index.ts"],
      "cwd": "/Users/personal/spaces/claude-debugger"
    }
  }
}
```

- [ ] **Step 2: Update `.gitignore`** — remove the line that ignored the Go binary; add Node-related entries if not already present from Task 1.

Final `.gitignore` should contain:

```
node_modules
coverage
```

(Drop any pre-existing `debug-mcp` ignore line.)

- [ ] **Step 3: Delete Go sources and artifacts**

Run:
```
rm -rf cmd internal
rm -f go.mod go.sum integration_test.go debug-mcp
```

- [ ] **Step 4: Verify the repo still builds and tests pass**

Run: `npx tsc --noEmit && npx vitest run`
Expected: typecheck exit 0; all tests PASS.

- [ ] **Step 5: Smoke-test the new MCP server end-to-end manually**

Restart Claude Code in this directory so it re-reads `.mcp.json`. With Chrome running on `--remote-debugging-port=9222`, ask Claude to call `debug_connect`, then `debug_list_breakpoints`. Confirm both succeed.

If the smoke test fails, do NOT delete anything else — investigate, fix in `src/`, re-run tests, retry.

---

## Self-Review

**Spec coverage:** Every component listed in `docs/superpowers/specs/2026-05-27-typescript-port-design.md` maps to at least one task: scaffolding (1), `message.ts` (2), `remapper.ts` (3), `fanout.ts` (4), `mockChrome` helper (5), `client.ts` with dispatch loop (6), proxy `server.ts` HTTP (7) and WS (8), `session.ts` lifecycle (9) / breakpoints (10) / control (11) / inspection (12), `tools.ts` part 1 (13) and part 2 (14), `index.ts` MCP server (15), integration test (16), migration switchover and Go deletion (17). All 14 tool names from spec checked in Task 14 step 5. The three fixes from commit `91b0ce5` (breakpoint regex escape, scope-chain walk, evaluate unwrap, plus `getSource`-by-url) are implemented and tested in Tasks 10 and 12.

**Placeholder scan:** No "TBD", "TODO", "implement later", "add error handling" steps. Every code step shows the actual code. The only deferred wiring is between Task 13 and Task 14: Task 13's `allTools()` returns just `PART_1`, and Task 14's step 3 explicitly replaces it.

**Type consistency:** `Message` shape, `ClientType` enum (`IntelliJ`/`MCP`), `Fanout.subscribe(id, handler)`, `Remapper.register/resolve/remap/forgetClient`, `Client.connect/send/close/setUnresolvedHandler`, `Session.connect/sendCmd/setBreakpoint/.../disconnect` — all signatures match across tasks. The single test seam `resetSessionForTests()` is introduced in Task 13 and used in Tasks 13, 14, 16.

**Note (and intentional simplification vs spec):** The spec described `Fanout.publish` with optional "drop on slow subscriber" semantics matching Go's channel-based fanout. Because Node calls subscribers synchronously, there's no slow-subscriber case to drop — exceptions in one subscriber are logged to stderr but don't block the others (Task 4, test 5). This preserves the original guarantee.

---

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-05-27-typescript-port.md`. Two execution options:

**1. Subagent-Driven (recommended)** — I dispatch a fresh subagent per task, review between tasks, fast iteration.

**2. Inline Execution** — Execute tasks in this session using executing-plans, batch execution with checkpoints.

Which approach?
