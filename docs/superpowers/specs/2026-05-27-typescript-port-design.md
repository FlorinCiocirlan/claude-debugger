# TypeScript/Node Port — Design

**Date:** 2026-05-27
**Status:** Approved, awaiting implementation plan
**Scope:** Full behavioral parity port of the Go `debug-mcp` project to TypeScript on Node.js

## Motivation

Personal/team preference. The current Go implementation works; this port is not driven by a defect, performance need, or distribution change. Goal is a clean rewrite with identical behavior so we can maintain the project in TypeScript.

## Goals

- Full feature parity with the Go implementation: all 14 MCP `debug_*` tools, the fan-out proxy that lets IntelliJ and Claude share a single Chrome session, identical user-facing behavior.
- A test suite that mirrors the Go test suite 1:1.
- No build step in the developer or end-user loop (`.mcp.json` runs source directly via `tsx`).
- Delete Go in place once the port is verified — single source of truth, no long-lived dual implementation.

## Non-goals (explicitly out of scope)

- Multi-target debugging (one connect = one Chrome page, same as today).
- Auto-attach to newly opened pages.
- Source-map awareness or pretty-printing inside `debug_get_source`.
- A typed CDP facade over the wire layer (can layer on later).
- Publishing to npm. The MCP server is run locally via `npx tsx`.

## Stack decisions

| Decision | Choice | Reason |
| --- | --- | --- |
| Runtime | Node 20+ | LTS, ESM-stable, has `node:test`/`stream/web` if needed. |
| Language tooling | TypeScript executed via `tsx` (no build) | Matches the current `go run` workflow. No `dist/` to commit, fast iteration. |
| MCP SDK | `@modelcontextprotocol/sdk` | First-party, stdio transport built in. |
| CDP transport | Raw `ws` package, `devtools-protocol` types-only package | The proxy requires a single upstream socket shared with IntelliJ; `chrome-remote-interface` would force a second connection and defeat the proxy's purpose. |
| Proxy implementation | `ws` for the WebSocket layer, `node:http` for `/json*` discovery proxy | Port Go logic 1:1. |
| Test framework | Vitest | Fast, TS-native, good DX. |
| Package layout | Single npm package, `src/` subfolders mirroring Go `internal/` | One package.json. Monorepo is overkill for one binary. |
| Migration | Replace Go in place once parity is verified | Avoids long-lived dual implementations. |

## Architecture

Single Node process, started by Claude Code via `.mcp.json`. `debug_connect` opens a WebSocket to Chrome's `--remote-debugging-port=9222` endpoint, picks a target, and starts the fan-out proxy listener on 9223 inside the same process. `debug_disconnect` tears both down. Process model and lifecycle are identical to the Go implementation today.

```
                    +-----------------------------+
                    |  Node process (debug-mcp)   |
+-----------+       |  +-----------------------+  |
|  Claude   | <-->  |  |  MCP server (stdio)   |  |
|  Code     |       |  |  src/mcp/tools.ts     |  |
+-----------+       |  +----------+------------+  |
                    |             |               |
                    |             v               |
                    |  +----------+------------+  |
                    |  |  Session              |  |
                    |  |  src/debugger/        |  |
                    |  +----------+------------+  |
                    |             | uses          |
                    |             v               |
                    |  +----------+------------+  |        +-------------+
                    |  |  Fanout + Remapper    +<-+------> |  IntelliJ   |
                    |  |  + Client (one ws)    |  | 9223   |  JS Debug   |
                    |  |  src/proxy/           |  | (ws)   +-------------+
                    |  +----------+------------+  |
                    +-------------|---------------+
                                  | 9222
                                  v
                          +---------------+
                          |    Chrome     |
                          +---------------+
```

## Repository layout

```
claude-debugger/
├── package.json          # name: debug-mcp, type: module
├── tsconfig.json         # strict, NodeNext, target ES2022
├── .mcp.json             # command: "npx", args: ["tsx", "src/index.ts"]
├── src/
│   ├── index.ts          # entrypoint (replaces cmd/debug-mcp/main.go)
│   ├── mcp/
│   │   └── tools.ts      # 14 tool definitions + handlers
│   ├── debugger/
│   │   └── session.ts    # CDP session, breakpoints, eval, locals
│   └── proxy/
│       ├── server.ts     # HTTP + WS listener on 9223
│       ├── client.ts     # Single upstream ws to Chrome 9222
│       ├── fanout.ts     # Event broadcast to subscribers
│       ├── remapper.ts   # Per-client request ID translation
│       └── message.ts    # CDP message envelope type
├── test/                 # Vitest specs, mirroring *_test.go
│   ├── proxy/
│   │   ├── client.test.ts
│   │   ├── fanout.test.ts
│   │   ├── message.test.ts
│   │   ├── remapper.test.ts
│   │   └── server.test.ts
│   ├── debugger/
│   │   └── session.test.ts
│   ├── mcp/
│   │   └── tools.test.ts
│   ├── helpers/
│   │   └── mockChrome.ts
│   └── integration.test.ts
├── skills/chrome-debugger/SKILL.md   # unchanged
└── docs/                              # unchanged
```

**Runtime deps:** `@modelcontextprotocol/sdk`, `ws`, `devtools-protocol` (types).
**Dev deps:** `tsx`, `typescript`, `vitest`, `@types/node`, `@types/ws`.

## Wire / transport layer

### `src/proxy/message.ts` — CDP envelope

```ts
export type Message = {
  id?: number;            // commands and command responses
  method?: string;        // commands and events
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
  sessionId?: string;     // CDP target session id, passed through unchanged
};

export type ClientId = "mcp" | string;  // "mcp" = in-process Session; UUID strings = IntelliJ WS clients
```

### `src/proxy/client.ts` — single upstream WebSocket

Wraps `ws.WebSocket`. One instance per `debug_connect`. Holds a write queue. Emits inbound messages on a single `EventEmitter` channel (`'message'`). No business logic.

Methods: `connect(): Promise<void>`, `send(raw: string): void`, `close(): Promise<void>`.

### `src/proxy/remapper.ts` — per-client request ID translation

Each client (`"mcp"` or an IntelliJ socket) has its own ID space starting at 1. The remapper assigns a globally unique upstream ID, remembers `(upstreamId → {clientId, originalId, onReply})`, and on a response from Chrome restores the original ID and routes the reply to the right client.

Methods:
- `register(clientId, originalId, onReply): upstreamId`
- `resolve(upstreamId): {clientId, originalId, onReply} | undefined`
- `forgetClient(clientId): void` (for disconnects — drops all pending entries for that client)

### `src/proxy/fanout.ts` — event distribution

Chrome events (frames with no `id`, only `method`) are broadcast to every subscribed client. The MCP Session subscribes once at startup; each IntelliJ WS connection subscribes on accept and unsubscribes on close.

Methods:
- `subscribe(clientId, handler: (msg: Message) => void): void`
- `unsubscribe(clientId): void`
- `publish(msg: Message): void`

### Inbound message dispatch loop

Lives in `session.ts` (matches Go's `eventLoop`):

1. Receive a frame from `client`.
2. If it has an `id` → command response → look up in `remapper`, restore `originalId`, deliver to that client only.
3. If it has no `id` → event → hand to `fanout` for broadcast.

This dispatch is total: every CDP frame has exactly one of those two shapes.

## Debugger Session (`src/debugger/session.ts`)

One class, `Session`. Constructed by `debug_connect`, torn down by `debug_disconnect`.

**State:**
- `client: ProxyClient`
- `fanout: Fanout`, `remapper: Remapper`
- `paused: { callFrames, reason, hitBreakpoints } | null` — last `Debugger.paused` event, cleared on resume.
- `scriptsByUrl: Map<string, ScriptParsed>` — accumulated `Debugger.scriptParsed` events.
- `breakpoints: Map<bpId, { url, line, column }>` — server-assigned breakpoint IDs.
- `pauseWaiters: Array<Deferred<PausedState>>` — drives `debug_wait_for_pause`.

**Command-and-wait** (replaces Go's reply channels):

```ts
async send<T>(method: string, params?: unknown): Promise<T> {
  const originalId = this.nextMcpId++;
  const deferred = new Deferred<Message>();
  const upstreamId = this.remapper.register("mcp", originalId, (reply) => deferred.resolve(reply));
  this.client.send(JSON.stringify({ id: upstreamId, method, params }));
  const reply = await withTimeout(deferred.promise, 10_000);
  if (reply.error) throw new CdpError(reply.error);
  return reply.result as T;
}
```

10-second timeout matches the Go default at `internal/debugger/session.go:164`. `CdpError` surfaces Chrome's `{ code, message }` verbatim.

**Event subscription** set once in the constructor:

```ts
this.fanout.subscribe("mcp", (msg) => {
  switch (msg.method) {
    case "Debugger.paused":       this.handlePaused(msg.params); break;
    case "Debugger.resumed":      this.paused = null; break;
    case "Debugger.scriptParsed": this.scriptsByUrl.set(params.url, params); break;
  }
});
```

**Connect sequence:**
1. GET `http://localhost:9222/json` → pick first `type === "page"` target.
2. Open `client` to `target.webSocketDebuggerUrl`.
3. Construct `Session`, subscribe to fanout, send `Debugger.enable` + `Runtime.enable` + `Page.enable` in parallel.
4. Start proxy server on `proxy_port` (default 9223), sharing `client`, `remapper`, `fanout`.
5. Return human-readable connect summary.

**Disconnect** closes the proxy listener, drops all IntelliJ WS sockets, closes the upstream client, clears state. Idempotent.

**Tool methods on Session:**
- `setBreakpoint(url, line, column?, condition?)` — `Debugger.setBreakpointByUrl` with regex-escaped URL (port the fix from commit `91b0ce5`).
- `getLocals(callFrameIndex)` — walk `paused.callFrames[i].scopeChain`, call `Runtime.getProperties` for each scope, flatten (port the scope-chain fix from `91b0ce5`).
- `evaluate(expression, callFrameIndex?)` — `Debugger.evaluateOnCallFrame` if paused + frame given, else `Runtime.evaluate`. Unwrap the `result` envelope (other fix from `91b0ce5`).
- `getCallStack()` — project `paused.callFrames` to `{ function, url, line, column }`.
- `getSource(scriptId | url)` — `Debugger.getScriptSource`.
- `stepOver`/`stepInto`/`stepOut`/`continue` — thin CDP wrappers.
- `setBreakpoint`/`removeBreakpoint`/`listBreakpoints`.
- `waitForPause(timeoutMs)` — push a Deferred onto `pauseWaiters`, race against timeout. If already paused on entry, resolve immediately.

**Concurrency note.** Node is single-threaded, so Go's `RLock`/`RUnlock` patterns translate to no-ops. The test suite shouldn't see any behavioral difference.

## Proxy server (`src/proxy/server.ts`) — IntelliJ-facing, port 9223

Owns a Node `http.Server` plus a `ws.WebSocketServer` in `noServer: true` mode so we route upgrades manually. Constructed by `Session.connect()` with references to the shared `client`, `remapper`, `fanout`. Holds no debugger state of its own — it's a router.

### HTTP discovery proxy

Chrome exposes `/json/version`, `/json/list`, `/json` on its debug port, returning JSON with embedded `webSocketDebuggerUrl` strings pointing at `ws://localhost:9222/devtools/page/<id>`. IntelliJ fetches these. Our server:

1. Proxies every non-WS request to `http://localhost:9222`.
2. On the way back, rewrites every `localhost:9222` substring in the response body to `localhost:9223` so IntelliJ opens its WebSocket to us.

Direct port of the Go `SetHTTPProxy` logic — `node:http` request with stream piping; a `Transform` stream rewrites the small JSON body.

### WebSocket upgrade

On `upgrade` for any `/devtools/...` path:

1. `clientId = randomUUID()`.
2. Accept the upgrade; obtain a `ws.WebSocket`.
3. `fanout.subscribe(clientId, ...)` — handler writes events to this socket as raw JSON.
4. On every inbound frame from IntelliJ: parse; if it has an `id`, `remapper.register(clientId, originalId, (reply) => ws.send(JSON.stringify(reply)))`, rewrite the `id` to the upstream id, forward to `client.send()`.
5. On `close` / `error`: `fanout.unsubscribe(clientId)`, `remapper.forgetClient(clientId)`.

**Path routing.** Today the Go code accepts any `/devtools/...` path and routes to the single upstream socket locked to one target. We do the same. Multi-target debugging is out of scope.

### Lifecycle

`Server.listen(port)` starts both http + ws. `Server.close()` (called from `debug_disconnect`):
1. Stop accepting new connections.
2. Close every open IntelliJ WS with code 1001 ("going away").
3. Close the HTTP server.
4. Resolve when all sockets are drained.

### Error handling

- If 9223 is already in use, fail `debug_connect` with a message naming the conflicting port.
- If the upstream Chrome socket dies mid-session, broadcast a synthetic close to all IntelliJ clients and tear down the Session. Subsequent `debug_*` calls return "Not connected. Call debug_connect first."
- The proxy never `process.exit`s. Listener errors log to stderr and surface in the next `debug_connect`.

## MCP server (`src/index.ts`, `src/mcp/tools.ts`)

`src/index.ts` boots `@modelcontextprotocol/sdk`'s stdio server, registers 14 tools, and serves until stdin closes. Mirror of `cmd/debug-mcp/main.go`.

`src/mcp/tools.ts` exports an `AllTools()` array (matching Go's `mcptools.AllTools()`) plus a `Handlers` map keyed by tool name. Each handler:
1. Coerces and validates arguments (port the Go `intArg`, `stringArg` helpers).
2. Calls the appropriate `Session` method, or returns "Not connected" if no session.
3. Wraps results in MCP `CallToolResult` text content.
4. Surfaces errors as `isError: true` results, not exceptions.

The 14 tool names are unchanged: `debug_connect`, `debug_disconnect`, `debug_set_breakpoint`, `debug_remove_breakpoint`, `debug_list_breakpoints`, `debug_continue`, `debug_step_over`, `debug_step_into`, `debug_step_out`, `debug_wait_for_pause`, `debug_get_locals`, `debug_get_call_stack`, `debug_evaluate`, `debug_get_source`.

## Testing strategy (Vitest)

One spec file per module, mirroring the existing `*_test.go` set. The Go tests are the contract.

### Unit specs

- `test/proxy/remapper.test.ts` — multiple clients, resolve in any order, `forgetClient` drops only that client's entries.
- `test/proxy/fanout.test.ts` — multi-subscriber broadcast, unsubscribe stops delivery, late subscriber doesn't see past events.
- `test/proxy/message.test.ts` — JSON envelope encode/decode round-trip.
- `test/proxy/client.test.ts` — connect to a fake WS server, send/receive, close cleanly, surface errors.
- `test/proxy/server.test.ts` — HTTP body rewrite (9222 → 9223), WS upgrade routes correctly, multiple concurrent IntelliJ clients each get their own ID space.
- `test/debugger/session.test.ts` — against a mock Chrome the test starts, exercise `setBreakpoint`, `getLocals` scope-chain walk, `evaluate` unwrap, `getCallStack`, `waitForPause` with and without prior pause, command timeout.
- `test/mcp/tools.test.ts` — validate each tool's schema and handler argument coercion, golden-string error messages.

### Integration spec

`test/integration.test.ts` — port `integration_test.go`. Stand up a mock Chrome, connect a Session through the real proxy server, have a second WS client connect to 9223 like IntelliJ. Assert: both clients can issue commands, both receive a shared `Debugger.paused` event, each only sees its own command responses.

### Mock Chrome helper

`test/helpers/mockChrome.ts` — `ws.WebSocketServer` plus a programmable handler `(conn, msg) => void`. Used by unit and integration specs.

### No real Chrome in CI

Same as Go today. The chrome-debugger SKILL still drives real Chrome at usage time; tests never spawn a browser.

### Coverage

`vitest run --coverage` in CI. No hard threshold initially — match Go's current coverage, don't regress.

## Error handling rules (project-wide)

- CDP errors surface verbatim as MCP tool results, prefixed with the failing method: `Debugger.setBreakpointByUrl: <message>`.
- Tool input validation errors are MCP `isError: true` results, not exceptions.
- A killed upstream socket invalidates the Session; in-flight `send()` rejects with `SessionClosedError`, which `tools.ts` maps to "Not connected. Call debug_connect first."
- The proxy never `process.exit`s. Listener errors log to stderr and surface in the next `debug_connect`.

## Migration plan (high-level phases)

The detailed step-by-step task list comes from `writing-plans` next.

1. **Add TS scaffolding alongside Go.** `package.json`, `tsconfig.json`, `src/` skeleton, Vitest config. Go still works; `.mcp.json` unchanged.
2. **Port proxy layer bottom-up.** `message.ts` → `remapper.ts` → `fanout.ts` → `client.ts` → `server.ts`, each with its ported test.
3. **Port Session and tools.** `session.ts`, then `tools.ts` and `index.ts`. Sanity-check against real Chrome.
4. **Port integration test.** When it passes against a mock, parity achieved.
5. **Switch over and delete Go in one commit.** Update `.mcp.json` to `npx tsx src/index.ts`. Delete `cmd/`, `internal/`, `go.mod`, `go.sum`, `integration_test.go`, the `debug-mcp` binary. Update `.gitignore` (drop the binary line; add `node_modules`, `coverage`). Restart Claude Code to pick up the new MCP server.
6. **Touch `skills/chrome-debugger/SKILL.md` only if any tool name, argument name, or default port changes.** Target: zero changes (full behavioral parity).

## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Subtle behavior drift between Go and TS implementations | Port the existing test suite 1:1 before changing any behavior; run both implementations briefly in parallel during phase 4. |
| `ws` library API differences from Go's `gorilla/websocket` (e.g., backpressure, close codes) | Specific tests for graceful close, queue overflow, partial writes. Documented in `client.test.ts`. |
| HTTP body rewrite truncating large `/json` responses if streamed incorrectly | The responses are small (KB-scale); buffer the body fully before rewrite. Verify with a test fixture. |
| `tsx` startup latency under `.mcp.json` | Measure once during phase 5. If unacceptable, fall back to a one-time `tsc` build with `node dist/index.js`. |
| Lost commits from `91b0ce5` (breakpoint regex escape, scope-chain walk, evaluate unwrap) | Explicitly enumerated as test cases in `session.test.ts`. |
