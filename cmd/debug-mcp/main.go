package main

import (
	"log"

	"github.com/mark3labs/mcp-go/server"
	mcptools "github.com/personal/claude-debugger/internal/mcp"
)

func main() {
	s := server.NewMCPServer("debug-mcp", "1.0.0",
		server.WithToolCapabilities(true),
	)

	handlers := map[string]server.ToolHandlerFunc{
		"debug_connect":           mcptools.HandleConnect,
		"debug_disconnect":        mcptools.HandleDisconnect,
		"debug_set_breakpoint":    mcptools.HandleSetBreakpoint,
		"debug_remove_breakpoint": mcptools.HandleRemoveBreakpoint,
		"debug_list_breakpoints":  mcptools.HandleListBreakpoints,
		"debug_continue":          mcptools.HandleContinue,
		"debug_step_over":         mcptools.HandleStepOver,
		"debug_step_into":         mcptools.HandleStepInto,
		"debug_step_out":          mcptools.HandleStepOut,
		"debug_wait_for_pause":    mcptools.HandleWaitForPause,
		"debug_get_locals":        mcptools.HandleGetLocals,
		"debug_get_call_stack":    mcptools.HandleGetCallStack,
		"debug_evaluate":          mcptools.HandleEvaluate,
		"debug_get_source":        mcptools.HandleGetSource,
	}

	for _, td := range mcptools.AllTools() {
		s.AddTool(td.Tool, handlers[td.Name])
	}

	if err := server.ServeStdio(s); err != nil {
		log.Fatal(err)
	}
}
