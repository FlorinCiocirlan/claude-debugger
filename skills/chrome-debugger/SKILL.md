---
name: chrome-debugger
description: Use when debugging frontend JavaScript or TypeScript bugs in Chrome and a debug session is available. Extends systematic-debugging Phase 1 with live runtime evidence. Trigger when the user reports a bug in a browser app and Chrome is running with --remote-debugging-port.
---

# Chrome Debugger Skill

## When to Use

Use this skill when:
- Debugging a frontend JavaScript or TypeScript bug
- Chrome is running with `--remote-debugging-port=9222` (IntelliJ's JS debug config)
- You want runtime evidence instead of guessing from static analysis

This skill extends `superpowers:systematic-debugging`. It replaces the static parts of Phase 1 (Read Error Messages, Gather Evidence) with live runtime observation. The four-phase structure of systematic-debugging still applies — this skill generates the Phase 1 evidence map.

## Prerequisites

- `debug-mcp` MCP server must be running (check: the `debug_connect` tool is available)
- Chrome must be launched with `--remote-debugging-port=9222`. Any of these works:
  - Start IntelliJ's JavaScript Debug run configuration (it launches Chrome with the flag automatically)
  - Launch Chrome manually: `/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222`

That's it. IntelliJ (if attached) uses its default direct connection to Chrome:9222 — no port-9223 reconfiguration needed. The MCP attaches alongside as a second CDP client.

### Advanced: bi-directional breakpoint mirroring

By default, MCP-set breakpoints don't appear in IntelliJ's gutter, and `debug_list_breakpoints` doesn't show IntelliJ-set ones. Execution still pauses correctly for both — they share the underlying Chrome target — they just don't share UI state.

If you want the full mirror (e.g., set a breakpoint via MCP and see it highlighted in IntelliJ, or vice-versa), do two things:
1. Connect with `debug_connect(use_proxy=true)` — starts a CDP proxy on port 9223.
2. Reconfigure IntelliJ's JS Debug to attach to `localhost:9223` instead of `:9222`.

The proxy intercepts breakpoint commands from both sides and replicates them. Skip unless you specifically need shared breakpoint UI.

## The Five-Step Protocol

### Step 1 — Source Analysis (before connecting)

Read the relevant source files using your `Read` tool. Identify:
- The full data flow path: where does the suspect data enter the system?
- Component boundaries: API call sites, state mutation points, event handlers, render triggers
- The exact data structure that is wrong and where it should be correct

Form an explicit written hypothesis before touching the debugger:
> "Data corruption likely occurs between X and Y because Z"

Do not connect to Chrome until you have this hypothesis. Breakpoints placed without intent are noise.

### Step 2 — Connect and Place Strategic Breakpoints

```
debug_connect()
```

Place 3–7 breakpoints at the component boundaries you identified. Aim for:
- **Entry point**: where the data first enters the flow (e.g., the API response handler)
- **Each transformation**: every function that mutates or derives the suspect value
- **Observable failure point**: the first place where the wrong value is visible to the user

```
debug_set_breakpoint(url="user.service.ts", line=42)   # API response handler
debug_set_breakpoint(url="user.reducer.ts", line=18)   # state mutation
debug_set_breakpoint(url="Profile.tsx", line=91)       # render reads state
```

Lines are 1-based editor line numbers — pass the line you see in your editor directly.

With `debug_connect(use_proxy=true)` (mirror mode) IntelliJ's gutter shows these breakpoints immediately. With the default direct connection it won't — execution still pauses correctly either way.

### Step 3 — Drive the Session

Tell the user what browser action to take to trigger the bug path. Example:
> "Please click the Submit button on the profile form in your browser."

Then drive execution:

```
debug_continue()
debug_wait_for_pause()          # wait for first breakpoint hit
debug_get_locals()              # capture all local variables
debug_evaluate(expression="this.userData") # test your specific hypothesis
debug_get_call_stack()          # understand call path

# If needed, step through a narrow section:
debug_step_over()
debug_get_locals()
debug_step_over()
debug_get_locals()

debug_continue()
debug_wait_for_pause()          # next breakpoint
# ... repeat for each breakpoint
```

**At each pause: capture the key values. Do not skip pauses.** The evidence map is built from what you observe at each stop.

### Step 4 — Build the Evidence Map

After visiting all breakpoints, produce a structured report:

```
=== Live Runtime Evidence ===

Breakpoint 1: user.service.ts:42 (API response handler)
  response.data.role: undefined        ✗ UNEXPECTED — DTO missing role field
  response.data.userId: "abc-123"      ✓ correct

Breakpoint 2: user.reducer.ts:18 (state mutation)
  action.payload.role: undefined       ← corruption confirmed here
  current state.user.role: "admin"     ← state was correct before this action

Breakpoint 3: Profile.tsx:91 (render)
  props.user.role: undefined           ← visible failure confirmed

ROOT CAUSE LOCATION: user.service.ts → DTO mapping (role field not mapped)
HYPOTHESIS CONFIRMED: API returns role but DTO class doesn't include it
```

Mark each observation as ✓ (expected) or ✗ (unexpected). The first ✗ is where you look for the fix.

### Step 5 — Hand Off

Call `debug_disconnect()` and continue with systematic-debugging Phase 2 (Pattern Analysis).

The evidence map IS your Phase 1 output. You now know:
- Exactly which component introduced the corruption
- The exact variable values at each boundary
- Which layer to focus on in Phase 2

Do not guess. Do not fix before completing Phase 2.

## Common Mistakes

| Mistake | Correction |
|---------|-----------|
| Setting breakpoints before reading source | Always read source first — breakpoints placed without a hypothesis are noise |
| Placing too many breakpoints (>7) | Focus on boundaries, not every line |
| Skipping `debug_get_locals()` at a pause | You need values at every stop to build the evidence map |
| Calling `debug_evaluate` with vague expressions | Evaluate specific expressions that test your hypothesis |
| Claiming root cause before visiting all breakpoints | Complete the full session — early pauses may be misleading |

## Troubleshooting

**`debug_connect` fails "cannot reach Chrome":**
- Verify Chrome is running with `--remote-debugging-port=9222`
- In IntelliJ, start the JavaScript Debug run configuration before invoking the skill (or launch Chrome manually with the flag)

**`debug_connect` attached to the wrong target (e.g. the DevTools window):**
- Pass `target_url_filter="localhost:5801"` (or whatever your app URL contains) to disambiguate.

**Breakpoint shows "no locations resolved":**
- Run `debug_list_sourcemaps(source_contains=<filename>)` to confirm the source map is loaded. Lazy-loaded chunks won't appear until the user navigates to the page that loads them. The breakpoint is held as *deferred* and rebinds automatically when the chunk loads.
- Run `debug_list_scripts(url_contains=<filename>)` to confirm Chrome has parsed the script.

**Breakpoint never hits (`debug_wait_for_pause` times out):**
- Make sure the user actually triggered the code path (reload, click, etc.).
- Breakpoint lines are 1-based editor line numbers — pass the line as shown in your editor; the tool converts to CDP's 0-indexed form internally.

**Mirror mode (use_proxy=true) — IntelliJ debug panel goes grey:**
- Proxy connection dropped. Call `debug_disconnect()` then `debug_connect(use_proxy=true)` again, and re-attach IntelliJ.

## Integration with systematic-debugging

This skill replaces Phase 1 steps 1–4 of systematic-debugging when a live Chrome session is available:

| systematic-debugging Phase 1 | This skill |
|------------------------------|-----------|
| Read Error Messages | Step 1: Source Analysis |
| Reproduce Consistently | Step 3: user triggers the action |
| Gather Evidence in Multi-Component Systems | Steps 3–4: breakpoints at each boundary |
| Trace Data Flow | Step 4: Evidence Map |

After this skill completes, continue at systematic-debugging Phase 2 with runtime-confirmed evidence.
