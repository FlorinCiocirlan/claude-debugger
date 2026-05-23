package mcp_test

import (
	"testing"

	mcptools "github.com/personal/claude-debugger/internal/mcp"
)

func TestToolsRegistered(t *testing.T) {
	tools := mcptools.AllTools()
	names := make(map[string]bool)
	for _, tool := range tools {
		names[tool.Name] = true
	}
	required := []string{
		"debug_connect", "debug_disconnect",
		"debug_set_breakpoint", "debug_remove_breakpoint", "debug_list_breakpoints",
		"debug_continue", "debug_step_over", "debug_step_into", "debug_step_out",
		"debug_wait_for_pause", "debug_get_locals", "debug_get_call_stack",
		"debug_evaluate", "debug_get_source",
	}
	for _, name := range required {
		if !names[name] {
			t.Errorf("tool %q not registered", name)
		}
	}
}
