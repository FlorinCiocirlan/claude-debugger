package proxy_test

import (
	"testing"

	"github.com/personal/claude-debugger/internal/proxy"
)

func TestRemapper_IntelliJAndMCPNeverCollide(t *testing.T) {
	r := proxy.NewRemapper()

	// IntelliJ sends ID 1
	remappedIJ := r.Remap(proxy.ClientIntelliJ, 1)
	// MCP sends ID 1
	remappedMCP := r.Remap(proxy.ClientMCP, 1)

	if remappedIJ == remappedMCP {
		t.Fatalf("ID collision: both remapped to %d", remappedIJ)
	}
}

func TestRemapper_ResolveRoutesBack(t *testing.T) {
	r := proxy.NewRemapper()

	replyCh := make(chan proxy.Message, 1)
	remapped := r.Register(proxy.ClientMCP, 5, replyCh)

	client, originalID, ch, ok := r.Resolve(remapped)
	if !ok {
		t.Fatal("resolve failed")
	}
	if client != proxy.ClientMCP {
		t.Errorf("got client %v, want MCP", client)
	}
	if originalID != 5 {
		t.Errorf("got originalID %d, want 5", originalID)
	}
	if ch != replyCh {
		t.Error("wrong reply channel")
	}
}

func TestRemapper_ResolveUnknownIDReturnsFalse(t *testing.T) {
	r := proxy.NewRemapper()
	_, _, _, ok := r.Resolve(99999)
	if ok {
		t.Error("expected false for unknown ID")
	}
}
