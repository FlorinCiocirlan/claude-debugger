# chrome-debugger

A Claude Code plugin that gives Claude a live Chrome debugger. It bundles:

- **`debug-mcp`** — an MCP server speaking the Chrome DevTools Protocol (breakpoints, stepping, locals, evaluation, source-map resolution).
- **the `chrome-debugger` skill** — a protocol that turns a live session into Phase 1 evidence for `systematic-debugging`, so Claude gathers runtime facts instead of guessing from static analysis.

## Why

Static reading guesses where data goes wrong. This attaches to a running app, sets breakpoints at component boundaries, and reports the actual variable values at each stop — so the bug is *observed*, not inferred.

## Prerequisites

- **Node 18+** (the server uses the global `fetch`).
- **Chrome launched with remote debugging**:

  ```bash
  # macOS
  /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222
  ```

  Any Chromium on any OS works with `--remote-debugging-port=9222`. IntelliJ's JavaScript Debug run configuration launches Chrome with the flag automatically.

## Install (Claude Code marketplace)

```
/plugin marketplace add FlorinCiocirlan/claude-debugger
/plugin install chrome-debugger@florin-tools
```

The MCP server starts automatically; the skill becomes available as `/chrome-debugger:chrome-debugger`.

## Tools

| Group | Tools |
|-------|-------|
| Session | `debug_connect`, `debug_disconnect` |
| Breakpoints | `debug_set_breakpoint`, `debug_remove_breakpoint`, `debug_list_breakpoints` |
| Control flow | `debug_continue`, `debug_step_over`, `debug_step_into`, `debug_step_out`, `debug_wait_for_pause` |
| Inspection | `debug_get_call_stack`, `debug_get_locals`, `debug_evaluate`, `debug_get_source` |
| Discovery | `debug_list_scripts`, `debug_list_sourcemaps` |

Breakpoint lines are **1-based editor line numbers** — pass the line as shown in your editor.

`debug_connect()` attaches directly alongside any existing debugger (IntelliJ, DevTools). Pass `use_proxy=true` to also start a CDP proxy (port 9223) that mirrors breakpoints into IntelliJ's gutter — only needed if you want shared breakpoint UI. See the skill for the full workflow.

## Development

```bash
npm install
npm test          # vitest (68 tests)
npm run typecheck # tsc --noEmit
npm start         # run the MCP server over stdio
```

Layout:

```
src/
  index.ts            # MCP stdio entrypoint
  mcp/tools.ts        # 16-tool registry
  debugger/           # CDP session + source-map resolution
  proxy/              # IntelliJ breakpoint-mirroring proxy
skills/chrome-debugger/SKILL.md
.claude-plugin/       # plugin.json + marketplace.json
```

## License

MIT — see [LICENSE](./LICENSE).
