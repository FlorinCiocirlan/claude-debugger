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
- Chrome must be launched with `--remote-debugging-port=9222` (IntelliJ does this automatically when you start a JavaScript Debug run configuration)
- IntelliJ's JS Debug config must point to port 9223 (the proxy)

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
debug_set_breakpoint("user.service.ts", 42)    # API response handler
debug_set_breakpoint("user.reducer.ts", 18)    # state mutation
debug_set_breakpoint("Profile.tsx", 91)        # render reads state
```

IntelliJ's gutter will show these breakpoints immediately.

### Step 3 — Drive the Session

Tell the user what browser action to take to trigger the bug path. Example:
> "Please click the Submit button on the profile form in your browser."

Then drive execution:

```
debug_continue()
debug_wait_for_pause()          # wait for first breakpoint hit
debug_get_locals()              # capture all local variables
debug_evaluate("this.userData") # test your specific hypothesis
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
- In IntelliJ, start the JavaScript Debug run configuration before invoking the skill

**Breakpoint never hits (`debug_wait_for_pause` times out):**
- The file pattern may not match the browser URL. Use `debug_evaluate` after pausing on a different breakpoint to check `window.location` and script URLs.
- The user may not have triggered the correct browser action

**IntelliJ's debug panel goes grey:**
- The proxy connection dropped. Call `debug_disconnect()` then `debug_connect()` again.

## Integration with systematic-debugging

This skill replaces Phase 1 steps 1–4 of systematic-debugging when a live Chrome session is available:

| systematic-debugging Phase 1 | This skill |
|------------------------------|-----------|
| Read Error Messages | Step 1: Source Analysis |
| Reproduce Consistently | Step 3: user triggers the action |
| Gather Evidence in Multi-Component Systems | Steps 3–4: breakpoints at each boundary |
| Trace Data Flow | Step 4: Evidence Map |

After this skill completes, continue at systematic-debugging Phase 2 with runtime-confirmed evidence.
