# Chrome Debugger Skill — Design Spec

**Date:** 2026-05-22  
**Status:** Approved

---

## Overview

A Claude Code skill that enables fully autonomous, live JavaScript/TypeScript debugging in Chrome. Claude reads source code, places strategic breakpoints via an MCP server, steps through execution, evaluates expressions, and produces a structured data-flow evidence map — all visible in real-time in IntelliJ's debug panel.

Extends `superpowers:systematic-debugging` by adding a *Live Runtime Evidence* sub-phase to Phase 1.

---

## Problem

When debugging frontend JS/TS bugs, Claude currently relies on static analysis and log reading. These provide incomplete evidence — state is reconstructed from logs rather than observed directly. The root cause of most data-flow bugs is only visible at runtime: the exact variable value at the exact call boundary where corruption occurs.

---

## Architecture

```
Chrome (--remote-debugging-port=9222)
        ↑ CDP WebSocket
        │
┌───────┴─────────────────────────────────┐
│            debug-mcp server             │
│                                         │
│  ┌──────────────┐   ┌────────────────┐  │
│  │  CDP Proxy   │   │   MCP Tools    │  │
│  │              │   │                │  │
│  │  WebSocket   │◄──┤ set_breakpoint │  │
│  │  server :9223│   │ step_over/into │  │
│  │              │   │ evaluate       │  │
│  │  ID remapper │   │ get_locals     │  │
│  │  Event fanout│   │ wait_for_pause │  │
│  └──────┬───────┘   └────────────────┘  │
└─────────┼───────────────────────────────┘
          ▼ CDP WebSocket (proxied)
    IntelliJ JS Debugger (:9223)
```

**Three components:**

1. **`debug-mcp` binary (Go)** — persistent MCP server. Connects outbound to Chrome on `9222`. Opens inbound proxy WebSocket on `9223` for IntelliJ. Handles CDP message ID remapping (prevents collision between IntelliJ's and Claude's concurrent commands). Fan-outs Chrome events to all connected clients.

2. **MCP Tools** — Claude calls these natively from Claude Code. No shell commands, no CLI process management.

3. **`SKILL.md`** — instructs Claude how to use the tools in a structured debugging workflow that extends systematic-debugging.

---

## User Setup (One-Time)

1. Add `debug-mcp` to `.claude/settings.json` as an MCP server
2. Change IntelliJ's **JavaScript Debug** run configuration: in *Run > Edit Configurations*, set the remote URL's port from `9222` → `9223` (the proxy). Chrome still starts on `9222` — only IntelliJ's attachment port changes.
3. Launch Chrome with `--remote-debugging-port=9222` as normal (IntelliJ's run config handles this)
4. Start a debug session in IntelliJ — it now connects through the proxy on `9223`

From this point forward, invoking the skill in any Claude Code session connects to the live Chrome session automatically.

---

## MCP Tools

| Tool | Parameters | Returns |
|------|-----------|---------|
| `debug_connect` | `port?: number` (default 9222) | session ID, connected page title |
| `debug_set_breakpoint` | `file: string, line: number` | breakpoint ID |
| `debug_remove_breakpoint` | `breakpointId: string` | — |
| `debug_list_breakpoints` | — | list of active breakpoints |
| `debug_continue` | — | — |
| `debug_step_over` | — | — |
| `debug_step_into` | — | — |
| `debug_step_out` | — | — |
| `debug_wait_for_pause` | `timeout?: number` | `{file, line, reason, callStack}` |
| `debug_get_locals` | `depth?: number` (default 2) | variable tree |
| `debug_get_call_stack` | — | stack frames with file/line |
| `debug_evaluate` | `expression: string` | result value + type |
| `debug_get_source` | `context?: number` (default 10) | source lines ± context around pause |
| `debug_disconnect` | — | — |

---

## CDP Proxy — ID Remapping

Chrome's CDP uses numeric message IDs. When two clients (IntelliJ + Claude via MCP) send concurrent commands, IDs collide. The proxy:

- Maintains a per-client ID namespace (e.g., IntelliJ IDs: 1–9999, Claude IDs: 10000–19999)
- Remaps outgoing IDs before forwarding to Chrome
- Remaps response IDs back before routing to the originating client
- Broadcasts all Chrome events (paused, resumed, scriptParsed, etc.) to all clients

Domain enablement (`Debugger.enable`, `Runtime.enable`) is tracked per-client and deduplicated — Chrome only receives one enable per domain regardless of how many clients request it.

---

## Skill Workflow — Live Runtime Evidence

This sub-phase runs inside systematic-debugging Phase 1, when a Chrome debug session is reachable.

### Step 1 — Source Analysis
Read relevant source files (using Claude Code's `Read` tool). Identify:
- The suspected data flow path (entry point → transformations → observable symptom)
- Component boundaries: API calls, state mutations, event handlers, renders
- The specific data structures that are expected vs. broken

Form an explicit hypothesis: *"Data corruption likely occurs between X and Y because Z."*

### Step 2 — Strategic Breakpoint Placement
Place 3–7 breakpoints at component boundaries, not randomly:
- **Entry**: where the data first enters the flow
- **Each transformation**: function calls that mutate or derive the suspect data
- **Observable failure point**: where the wrong value is first visible to the user

Call `debug_set_breakpoint` for each. IntelliJ's gutter immediately shows the breakpoints.

### Step 3 — Drive the Session
Tell the user which browser action to take to trigger the bug path (e.g., "click Submit on the profile form"). Then:

```
debug_continue() 
debug_wait_for_pause()     → first breakpoint hit
debug_get_locals()         → capture full variable state
debug_evaluate(<expr>)     → test hypothesis-specific expressions
debug_step_over() × N      → walk through narrow sections
debug_get_locals()         → capture state after each step
debug_continue()
debug_wait_for_pause()     → next breakpoint
... repeat
debug_disconnect()
```

### Step 4 — Evidence Map
Produce a structured report for each breakpoint stop:

```
Breakpoint 1: user.service.ts:42
  userId: "abc-123"          ✓ correct
  payload.role: undefined    ✗ UNEXPECTED — should be "admin"

Breakpoint 2: user.reducer.ts:18
  action.payload.role: undefined  ← corruption confirmed upstream of reducer
  state.user.role: "admin"        ← previous state was correct

Root cause location: between API response parsing and action dispatch
Hypothesis: API response shape mismatch — role field missing from DTO mapping
```

### Step 5 — Hand Off to Phase 2
The evidence map is the Phase 1 output. Continue with systematic-debugging Phase 2 (Pattern Analysis) using the runtime-confirmed location. No guessing required.

---

## Project Structure

```
claude-debugger/
├── cmd/
│   └── debug-mcp/
│       └── main.go          # MCP server entrypoint
├── internal/
│   ├── proxy/
│   │   ├── proxy.go         # CDP WebSocket proxy + ID remapper
│   │   └── fanout.go        # Event broadcasting to all clients
│   ├── mcp/
│   │   └── tools.go         # MCP tool definitions and handlers
│   └── debugger/
│       └── session.go       # High-level session state management
├── skills/
│   └── chrome-debugger/
│       └── SKILL.md         # The Claude Code skill
├── docs/
│   └── superpowers/
│       └── specs/
│           └── 2026-05-22-chrome-debugger-skill-design.md
└── go.mod
```

---

## Key Design Decisions

**Go for the MCP server:** Single static binary, no runtime dependency, consistent with AlmogBaku/debug-skill style, easy to distribute.

**MCP over CLI:** Claude Code calls tools natively — no shell process management, no parsing CLI output, no session state in files. The MCP server holds session state in memory.

**CDP proxy over DAP:** The user's IntelliJ uses Chrome's CDP directly (JavaScript Debug run config). A CDP proxy preserves this existing workflow. DAP would require reconfiguring IntelliJ to use a different debug adapter, adding setup friction.

**Fully autonomous:** Claude reads source before connecting, so breakpoints are placed with intent. The skill does not pause to ask questions mid-session — it drives to completion and hands a full evidence map to the user.

**Extends, not replaces, systematic-debugging:** The live debugging phase is Phase 1 evidence gathering. The four-phase structure, root-cause discipline, and no-guessing rules of systematic-debugging remain in force.

---

## Out of Scope

- Node.js backend debugging (different debug port setup, future extension)
- TypeScript source map resolution (handled by Chrome/js-debug natively — breakpoints by source file path work as-is when source maps are configured)
- Breakpoint persistence across sessions (breakpoints are set fresh each invocation based on current source analysis)
- Multi-tab Chrome sessions (single target per session; multi-tab is a future extension)
