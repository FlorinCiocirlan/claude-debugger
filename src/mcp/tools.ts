import { Session, SessionClosedError, CdpError } from "../debugger/session.js";

let session: Session | null = null;

export function resetSessionForTests(): void {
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
    description: "Attach the MCP to Chrome's CDP debug port. Defaults to a direct connection alongside any already-attached debugger (IntelliJ, DevTools). Set use_proxy=true to also start the IntelliJ proxy on proxy_port (9223 default) — only needed if you want IntelliJ's gutter to show MCP-set breakpoints and debug_list_breakpoints to show IntelliJ's. Call once before any other debug tools.",
    inputSchema: {
      type: "object",
      properties: {
        chrome_http_base: { type: "string", description: "Chrome /json base URL", default: "http://localhost:9222" },
        use_proxy: { type: "boolean", description: "Start the IntelliJ proxy for bi-directional breakpoint mirroring. Default false (direct connection).", default: false },
        proxy_port: { type: "number", description: "Port the proxy listens on when use_proxy=true. Ignored otherwise.", default: 9223 },
        target_url_filter: { type: "string", description: "Substring match for target.url" },
      },
    },
  },
  handler: (args) => safe(async () => {
    if (session) await session.disconnect();
    const useProxy = args["use_proxy"] === true;
    session = await Session.connect({
      chromeHttpBase: args["chrome_http_base"],
      useProxy,
      proxyPort: typeof args["proxy_port"] === "number" ? args["proxy_port"] : 9223,
      targetUrlFilter: args["target_url_filter"],
    });
    const lines = [
      `Connected to "${session.info.title}" via ${session.info.wsUrl}`,
    ];
    if (session.info.useProxy) {
      lines.push(`IntelliJ proxy listening on :${session.info.proxyPort}`);
      lines.push(`Point IntelliJ's Chrome debug config to port ${session.info.proxyPort}`);
    } else {
      lines.push(`Direct CDP attach — no proxy. IntelliJ can stay attached to Chrome:${new URL(session.info.wsUrl).port} directly. Use use_proxy=true if you want bi-directional breakpoint mirroring.`);
    }
    return ok(lines.join("\n"));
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
        line: { type: "number", description: "1-based editor line number (as shown in your editor)." },
        column: { type: "number" },
        condition: { type: "string" },
      },
    },
  },
  handler: withSession(async (s, a) => {
    const r = await s.setBreakpoint({ url: String(a["url"]), lineNumber: Number(a["line"]) - 1, columnNumber: a["column"] !== undefined ? Number(a["column"]) : undefined, condition: a["condition"] });
    if (r.locations.length === 0) {
      return ok(`Set breakpoint ${r.breakpointId} at ${a["url"]}:${a["line"]} — WARNING: no locations resolved. urlRegex matched no loaded script and no source-map source contained this path. Use debug_list_scripts or debug_list_sourcemaps to see what Chrome has loaded.`);
    }
    const via = r.resolvedVia ? ` (via ${r.resolvedVia})` : "";
    const locs = r.locations.map((l) => `  ↳ scriptId=${l.scriptId} ${l.scriptUrl ?? "(url unknown)"}:${l.lineNumber}${l.columnNumber !== undefined ? ":" + l.columnNumber : ""}`).join("\n");
    return ok(`Set breakpoint ${r.breakpointId} at ${a["url"]}:${a["line"]}${via}\nResolved to ${r.locations.length} location(s):\n${locs}`);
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
    await s.removeBreakpoint(String(a["breakpoint_id"]));
    return ok(`Removed ${a["breakpoint_id"]}`);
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
    return ok(list.map((b) => `[${b.source}] ${b.breakpointId}  ${b.url}:${b.lineNumber}${b.columnNumber !== undefined ? ":" + b.columnNumber : ""}${b.condition ? "  if " + b.condition : ""}`).join("\n"));
  }),
};

const debugListSourcemaps: ToolEntry = {
  name: "debug_list_sourcemaps",
  definition: {
    name: "debug_list_sourcemaps",
    description: "List source maps loaded by the debugger. Shows which scripts have parsed source maps and the source paths each map exposes.",
    inputSchema: { type: "object", properties: { source_contains: { type: "string", description: "Only show maps that have at least one source containing this substring" } } },
  },
  handler: withSession(async (s, a) => {
    const filter = typeof a["source_contains"] === "string" ? a["source_contains"] : null;
    const maps = s.listSourceMaps().filter((m) => !filter || m.sources.some((src) => src.includes(filter)));
    if (maps.length === 0) return ok(filter ? `No source maps with a source containing "${filter}".` : "No source maps loaded.");
    return ok(maps.map((m) => {
      const matching = filter ? m.sources.filter((src) => src.includes(filter)) : m.sources;
      const shown = matching.slice(0, 10).join(", ");
      const more = matching.length > 10 ? ` …(+${matching.length - 10} more)` : "";
      return `${m.scriptId}  ${m.scriptUrl}\n  sources [${matching.length}/${m.sources.length}]: ${shown}${more}`;
    }).join("\n"));
  }),
};

const debugListScripts: ToolEntry = {
  name: "debug_list_scripts",
  definition: {
    name: "debug_list_scripts",
    description: "List scripts the debugger has seen (Debugger.scriptParsed events). Useful when a breakpoint fails to resolve — shows what URLs and source maps Chrome has loaded.",
    inputSchema: { type: "object", properties: { url_contains: { type: "string", description: "Only show scripts whose url includes this substring" } } },
  },
  handler: withSession(async (s, a) => {
    const filter = typeof a["url_contains"] === "string" ? a["url_contains"] : null;
    const scripts = s.listScripts().filter((sc) => sc.url && (!filter || sc.url.includes(filter)));
    if (scripts.length === 0) return ok(filter ? `No scripts matching "${filter}".` : "No scripts seen yet.");
    return ok(scripts.map((sc) => `${sc.scriptId}  ${sc.url}${sc.sourceMapURL ? "  (sourceMap=" + sc.sourceMapURL + ")" : ""}`).join("\n"));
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

const PART_1 = [debugConnect, debugDisconnect, debugSetBreakpoint, debugRemoveBreakpoint, debugListBreakpoints, debugListScripts, debugListSourcemaps, debugContinue, debugStepOver, debugStepInto, debugStepOut];

const debugWaitForPause: ToolEntry = {
  name: "debug_wait_for_pause",
  definition: {
    name: "debug_wait_for_pause",
    description: "Wait until the debugger pauses (breakpoint hit, exception, step complete).",
    inputSchema: { type: "object", properties: { timeout_ms: { type: "number", default: 30000 } } },
  },
  handler: withSession(async (s, a) => {
    const state = await s.waitForPause(typeof a["timeout_ms"] === "number" ? a["timeout_ms"] : 30_000);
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
    const locals = await s.getLocals(typeof a["call_frame_index"] === "number" ? a["call_frame_index"] : 0);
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
    const v = await s.evaluate(String(a["expression"]), a["call_frame_index"] !== undefined ? Number(a["call_frame_index"]) : undefined);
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
    const src = await s.getSource({ scriptId: a["script_id"], url: a["url"] });
    return ok(src);
  }),
};

const PART_2 = [debugWaitForPause, debugGetCallStack, debugGetLocals, debugEvaluate, debugGetSource];

export function allTools(): ToolEntry[] { return [...PART_1, ...PART_2]; }
