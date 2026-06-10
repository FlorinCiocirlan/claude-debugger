---
name: chrome-debugger
description: Use when debugging frontend JavaScript or TypeScript bugs in Chrome and a debug session is available. Extends systematic-debugging Phase 1 with live runtime evidence. Trigger when the user reports a bug in a browser app. Auto-discovers Chrome remote debugging port across IntelliJ, VSCode, and Cursor.
author: FlorinCiocirlan
version: 1.0.0
tags: [debugging, chrome, javascript, typescript, devtools, breakpoints, frontend]
requires: [debug-mcp]
---

# How to Debug a Frontend Bug with Chrome DevTools

This skill drives a live Chrome debug session to locate bugs through runtime evidence rather than static analysis.

## Prerequisites

- Chrome running with `--remote-debugging-port` (via your IDE or manually)
- `debug-mcp` MCP server installed and connected

### Install debug-mcp

```bash
claude plugin install FlorinCiocirlan/claude-debugger
```

After installing, verify the `debug_connect` tool is listed in your available tools.

If you prefer to configure it manually, add to your `.mcp.json`:

```json
{
  "mcpServers": {
    "debug-mcp": {
      "command": "npx",
      "args": ["tsx", "${CLAUDE_PLUGIN_ROOT}/src/index.ts"]
    }
  }
}
```

## Steps

### 1. Get the app URL

Ask the user:

> "What's your app URL? (e.g. `localhost:4200`)"

Store the answer as `APP_URL`.

### 2. Discover the Chrome debug port

Try the fixed ports first:

```bash
curl -s http://localhost:9222/json/version
curl -s http://localhost:9223/json/version
```

If neither responds, read the dynamic port IntelliJ writes to disk:

**macOS:**
```bash
find ~/Library/Caches/JetBrains/IntelliJIdea*/JavaScriptDebugger \
  -name "DevToolsActivePort" -print0 \
  | xargs -0 ls -t 2>/dev/null | head -1 | xargs cat
```

**Linux:**
```bash
find ~/.cache/JetBrains/IntelliJIdea*/JavaScriptDebugger \
  -name "DevToolsActivePort" -print0 \
  | xargs -0 ls -t 2>/dev/null | head -1 | xargs cat
```

**Windows (PowerShell):**
```powershell
Get-ChildItem "$env:APPDATA\JetBrains\IntelliJIdea*\JavaScriptDebugger\DevToolsActivePort" |
  Sort-Object LastWriteTime -Desc | Select-Object -First 1 | Get-Content
```

If no port is found, tell the user:
> "Chrome debug port not found. Start your IDE's debug configuration or launch Chrome manually with `--remote-debugging-port=9222`."

### 3. Read source and form a hypothesis

Before connecting, read the relevant source files. Trace:
- Where the suspect data enters the system
- Each function that transforms it
- Where the wrong value first appears to the user

Write an explicit hypothesis before placing any breakpoints:
> "Data corruption likely occurs between X and Y because Z"

### 4. Connect and place breakpoints

```
debug_connect(chrome_http_base="http://localhost:<PORT>", target_url_filter="<APP_URL>")
```

Place 3–7 breakpoints at component boundaries:

```
debug_set_breakpoint(url="user.service.ts", line=42)   # entry: API response handler
debug_set_breakpoint(url="user.reducer.ts", line=18)   # transform: state mutation
debug_set_breakpoint(url="profile.component.ts", line=91) # failure: render reads state
```

Lines are 1-based editor line numbers.

### 5. Drive the session

Tell the user what action to take to trigger the bug:
> "Please click Checkout in your browser."

Then step through the execution:

```
debug_continue()
debug_wait_for_pause()
debug_get_locals()
debug_evaluate(expression="<your hypothesis expression>")
debug_get_call_stack()

# step through a narrow section if needed:
debug_step_over()
debug_get_locals()

debug_continue()
debug_wait_for_pause()
# repeat for each breakpoint
```

Capture values at every pause. Do not skip pauses.

### 6. Build the evidence map

After all breakpoints are visited, produce:

```
=== Live Runtime Evidence ===

Breakpoint 1: user.service.ts:42 (API response handler)
  response.data.role: undefined        ✗ UNEXPECTED — DTO missing role field
  response.data.userId: "abc-123"      ✓ correct

Breakpoint 2: user.reducer.ts:18 (state mutation)
  action.payload.role: undefined       ← corruption confirmed here
  current state.user.role: "admin"     ← state correct before this action

Breakpoint 3: profile.component.ts:91 (render)
  props.user.role: undefined           ← visible failure confirmed

ROOT CAUSE LOCATION: user.service.ts → DTO mapping (role field not mapped)
HYPOTHESIS CONFIRMED: API returns role but DTO class doesn't include it
```

Mark each value ✓ (expected) or ✗ (unexpected). The first ✗ is the fix target.

### 7. Disconnect

```
debug_disconnect()
```

## Variations

### Mirror breakpoints into IntelliJ's gutter

By default, MCP-set breakpoints don't appear in IntelliJ's gutter. If you want full two-way sync:

1. Connect with the proxy flag:
   ```
   debug_connect(chrome_http_base="http://localhost:<PORT>", target_url_filter="<APP_URL>", use_proxy=true)
   ```
2. In IntelliJ's JS Debug configuration, change the attach port from `:9222` to `:9223`.

Execution pauses correctly either way — this only affects gutter visibility.

## Troubleshooting

**`debug_connect` fails with "cannot reach Chrome":**
Verify Chrome is running with `--remote-debugging-port=9222`. In IntelliJ, start the JavaScript Debug configuration before invoking this skill.

**Connected to wrong target (e.g. the DevTools window):**
Pass `target_url_filter="<APP_URL>"` to disambiguate.

**Breakpoint shows "no locations resolved":**
```
debug_list_sourcemaps(source_contains="<filename>")
debug_list_scripts(url_contains="<filename>")
```
Lazy-loaded chunks won't appear until the user navigates to the page that loads them. The breakpoint is held as deferred and rebinds automatically.

**`debug_wait_for_pause` times out:**
Confirm the user triggered the code path. Check that line numbers match your editor (1-based).

**Mirror mode — IntelliJ debug panel goes grey:**
Proxy dropped. Call `debug_disconnect()`, then `debug_connect(use_proxy=true)`, then re-attach IntelliJ.
