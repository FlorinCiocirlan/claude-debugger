package mcp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/personal/claude-debugger/internal/debugger"
)

var (
	sessionMu sync.Mutex
	session   *debugger.Session
)

type ToolDef struct {
	Name string
	Tool mcp.Tool
}

// AllTools returns all tool definitions (for registration and testing).
func AllTools() []ToolDef {
	return []ToolDef{
		{Name: "debug_connect", Tool: connectTool},
		{Name: "debug_disconnect", Tool: disconnectTool},
		{Name: "debug_set_breakpoint", Tool: setBreakpointTool},
		{Name: "debug_remove_breakpoint", Tool: removeBreakpointTool},
		{Name: "debug_list_breakpoints", Tool: listBreakpointsTool},
		{Name: "debug_continue", Tool: continueTool},
		{Name: "debug_step_over", Tool: stepOverTool},
		{Name: "debug_step_into", Tool: stepIntoTool},
		{Name: "debug_step_out", Tool: stepOutTool},
		{Name: "debug_wait_for_pause", Tool: waitForPauseTool},
		{Name: "debug_get_locals", Tool: getLocalsTool},
		{Name: "debug_get_call_stack", Tool: getCallStackTool},
		{Name: "debug_evaluate", Tool: evaluateTool},
		{Name: "debug_get_source", Tool: getSourceTool},
	}
}

func ok(text string) (*mcp.CallToolResult, error) {
	return mcp.NewToolResultText(text), nil
}

func fail(err error) (*mcp.CallToolResult, error) {
	return mcp.NewToolResultError(err.Error()), nil
}

func getSession() (*debugger.Session, error) {
	sessionMu.Lock()
	defer sessionMu.Unlock()
	if session == nil {
		return nil, fmt.Errorf("not connected — call debug_connect first")
	}
	// Safe: MCP stdio is sequential; concurrent disconnect is not expected.
	return session, nil
}

func intArg(req mcp.CallToolRequest, key string, def int) int {
	if v, ok := req.Params.Arguments[key]; ok {
		if f, ok := v.(float64); ok {
			return int(f)
		}
	}
	return def
}

func strArg(req mcp.CallToolRequest, key string) string {
	if v, ok := req.Params.Arguments[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// --- Tool definitions ---

var connectTool = mcp.NewTool("debug_connect",
	mcp.WithDescription("Connect to Chrome's CDP debug port and start the IntelliJ proxy. Call once before any other debug tools."),
	mcp.WithNumber("port", mcp.Description("Chrome debug port"), mcp.DefaultNumber(9222)),
	mcp.WithNumber("proxy_port", mcp.Description("Proxy port for IntelliJ"), mcp.DefaultNumber(9223)),
)

var disconnectTool = mcp.NewTool("debug_disconnect",
	mcp.WithDescription("Disconnect from Chrome and shut down the IntelliJ proxy."),
)

var setBreakpointTool = mcp.NewTool("debug_set_breakpoint",
	mcp.WithDescription("Set a breakpoint at a source file and line number. The file parameter is matched as a URL pattern (e.g. 'user.service.ts'). Line numbers are 1-indexed."),
	mcp.WithString("file", mcp.Required(), mcp.Description("Source file name or path fragment to match")),
	mcp.WithNumber("line", mcp.Required(), mcp.Description("1-indexed line number")),
)

var removeBreakpointTool = mcp.NewTool("debug_remove_breakpoint",
	mcp.WithDescription("Remove a breakpoint by its ID (returned by debug_set_breakpoint)."),
	mcp.WithString("breakpoint_id", mcp.Required(), mcp.Description("Breakpoint ID to remove")),
)

var listBreakpointsTool = mcp.NewTool("debug_list_breakpoints",
	mcp.WithDescription("List all active breakpoints in the current session."),
)

var continueTool = mcp.NewTool("debug_continue",
	mcp.WithDescription("Resume execution until the next breakpoint or end of program."),
)

var stepOverTool = mcp.NewTool("debug_step_over",
	mcp.WithDescription("Step over the current line (execute it without entering function calls)."),
)

var stepIntoTool = mcp.NewTool("debug_step_into",
	mcp.WithDescription("Step into the function call on the current line."),
)

var stepOutTool = mcp.NewTool("debug_step_out",
	mcp.WithDescription("Step out of the current function, pausing at the caller."),
)

var waitForPauseTool = mcp.NewTool("debug_wait_for_pause",
	mcp.WithDescription("Block until the debugger hits a breakpoint. Returns pause location and call stack. Use after debug_continue or after asking the user to trigger a browser action."),
	mcp.WithNumber("timeout_ms", mcp.Description("Timeout in milliseconds (default 30000)"), mcp.DefaultNumber(30000)),
)

var getLocalsTool = mcp.NewTool("debug_get_locals",
	mcp.WithDescription("Get all local variables at the current pause point."),
)

var getCallStackTool = mcp.NewTool("debug_get_call_stack",
	mcp.WithDescription("Get the full call stack at the current pause point."),
)

var evaluateTool = mcp.NewTool("debug_evaluate",
	mcp.WithDescription("Evaluate a JavaScript expression in the current call frame scope."),
	mcp.WithString("expression", mcp.Required(), mcp.Description("JS expression to evaluate")),
)

var getSourceTool = mcp.NewTool("debug_get_source",
	mcp.WithDescription("Get source lines around the current pause point."),
	mcp.WithNumber("context", mcp.Description("Lines of context above and below current line (default 10)"), mcp.DefaultNumber(10)),
)

// --- Handlers ---

func HandleConnect(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	port := intArg(req, "port", 9222)
	proxyPort := intArg(req, "proxy_port", 9223)

	// Discover the first debuggable page
	resp, err := http.Get(fmt.Sprintf("http://localhost:%d/json", port))
	if err != nil {
		return fail(fmt.Errorf("cannot reach Chrome on port %d: %w", port, err))
	}
	defer resp.Body.Close()
	type chromeTarget struct {
		Title                string `json:"title"`
		WebSocketDebuggerUrl string `json:"webSocketDebuggerUrl"`
	}
	var targets []chromeTarget
	if err := json.NewDecoder(resp.Body).Decode(&targets); err != nil {
		return fail(fmt.Errorf("failed to decode Chrome targets from port %d: %w", port, err))
	}
	if len(targets) == 0 {
		return fail(fmt.Errorf("no debuggable Chrome targets found on port %d", port))
	}
	var target chromeTarget
	found := false
	for _, t := range targets {
		if t.WebSocketDebuggerUrl != "" {
			target = t
			found = true
			break
		}
	}
	if !found {
		return fail(fmt.Errorf("no targets with a debugger URL found on port %d (found %d targets, none with webSocketDebuggerUrl)", port, len(targets)))
	}

	sessionMu.Lock()
	defer sessionMu.Unlock()
	if session != nil {
		session.Disconnect()
	}
	sess, err := debugger.NewSession(target.WebSocketDebuggerUrl, proxyPort)
	if err != nil {
		return fail(err)
	}
	if err := sess.EnableDebugger(); err != nil {
		sess.Disconnect()
		return fail(err)
	}
	session = sess
	return ok(fmt.Sprintf("Connected to \"%s\" via %s\nIntelliJ proxy listening on :%d\nPoint IntelliJ's Chrome debug config to port %d",
		target.Title, target.WebSocketDebuggerUrl, proxyPort, proxyPort))
}

func HandleDisconnect(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sessionMu.Lock()
	defer sessionMu.Unlock()
	if session == nil {
		return ok("not connected")
	}
	session.Disconnect()
	session = nil
	return ok("disconnected")
}

func HandleSetBreakpoint(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	file := strArg(req, "file")
	line := intArg(req, "line", 0)
	id, err := sess.SetBreakpoint(file, line)
	if err != nil {
		return fail(err)
	}
	return ok(fmt.Sprintf("Breakpoint set: %s:%d (id: %s)", file, line, id))
}

func HandleRemoveBreakpoint(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	bpID := strArg(req, "breakpoint_id")
	if err := sess.RemoveBreakpoint(bpID); err != nil {
		return fail(err)
	}
	return ok("removed")
}

func HandleListBreakpoints(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	bps := sess.ListBreakpoints()
	if len(bps) == 0 {
		return ok("no breakpoints set")
	}
	var sb strings.Builder
	for _, bp := range bps {
		fmt.Fprintf(&sb, "%s  %s:%d\n", bp.ID, bp.File, bp.Line)
	}
	return ok(sb.String())
}

func HandleContinue(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	if err := sess.Continue(); err != nil {
		return fail(err)
	}
	return ok("resumed")
}

func HandleStepOver(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	if err := sess.StepOver(); err != nil {
		return fail(err)
	}
	return ok("stepped over")
}

func HandleStepInto(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	if err := sess.StepInto(); err != nil {
		return fail(err)
	}
	return ok("stepped into")
}

func HandleStepOut(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	if err := sess.StepOut(); err != nil {
		return fail(err)
	}
	return ok("stepped out")
}

func HandleWaitForPause(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	timeoutMs := intArg(req, "timeout_ms", 30000)
	ctx2, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	ps, err := sess.WaitForPause(ctx2)
	if err != nil {
		return fail(err)
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "Paused (reason: %s)\n", ps.Reason)
	for i, frame := range ps.CallFrames {
		fmt.Fprintf(&sb, "  #%d %s @ %s line %d\n", i, frame.FunctionName, frame.URL, frame.Location.LineNumber+1)
	}
	return ok(sb.String())
}

func HandleGetLocals(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	result, err := sess.GetLocals(2)
	if err != nil {
		return fail(err)
	}
	return ok(string(result))
}

func HandleGetCallStack(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	frames := sess.GetCallStack()
	var sb strings.Builder
	for i, frame := range frames {
		fmt.Fprintf(&sb, "#%d %s @ %s:%d\n", i, frame.FunctionName, frame.URL, frame.Location.LineNumber+1)
	}
	return ok(sb.String())
}

func HandleEvaluate(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	expr := strArg(req, "expression")
	result, err := sess.Evaluate(expr)
	if err != nil {
		return fail(err)
	}
	return ok(string(result))
}

func HandleGetSource(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	contextLines := intArg(req, "context", 10)
	source, currentLine, err := sess.GetSource(contextLines)
	if err != nil {
		return fail(err)
	}
	lines := strings.Split(source, "\n")
	// source is already windowed by session.GetSource; just add line numbers
	// currentLine is 0-indexed; the window starts at currentLine-contextLines
	startLineNo := currentLine - contextLines
	if startLineNo < 0 {
		startLineNo = 0
	}
	var sb strings.Builder
	for i, line := range lines {
		lineNo := startLineNo + i + 1
		marker := "  "
		if lineNo-1 == currentLine {
			marker = "→ "
		}
		fmt.Fprintf(&sb, "%s%4d: %s\n", marker, lineNo, line)
	}
	return ok(sb.String())
}
