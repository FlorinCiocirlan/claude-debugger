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
      chromeHttpBase: args["chrome_http_base"],
      proxyPort: typeof args["proxy_port"] === "number" ? args["proxy_port"] : 9223,
      targetUrlFilter: args["target_url_filter"],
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
    const r = await s.setBreakpoint({ url: String(a["url"]), lineNumber: Number(a["line"]), columnNumber: a["column"] !== undefined ? Number(a["column"]) : undefined, condition: a["condition"] });
    return ok(`Set breakpoint ${r.breakpointId} at ${a["url"]}:${a["line"]}`);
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
