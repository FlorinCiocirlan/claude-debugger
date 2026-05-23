package proxy

import "sync"

type ClientType int

const (
	ClientIntelliJ ClientType = iota
	ClientMCP
)

const (
	intellijOffset = 10000
	mcpOffset      = 20000
)

type pending struct {
	client     ClientType
	originalID int
	replyCh    chan Message
}

type Remapper struct {
	mu      sync.Mutex
	pending map[int]pending
}

func NewRemapper() *Remapper {
	return &Remapper{pending: make(map[int]pending)}
}

// Remap returns a Chrome-safe ID for the given client's original ID.
// Does NOT register a reply channel — use Register for MCP requests that need replies.
func (r *Remapper) Remap(client ClientType, originalID int) int {
	switch client {
	case ClientIntelliJ:
		return originalID + intellijOffset
	default:
		return originalID + mcpOffset
	}
}

// Register remaps the ID and stores a reply channel. Returns the Chrome-safe ID.
func (r *Remapper) Register(client ClientType, originalID int, replyCh chan Message) int {
	remapped := r.Remap(client, originalID)
	r.mu.Lock()
	r.pending[remapped] = pending{client, originalID, replyCh}
	r.mu.Unlock()
	return remapped
}

// Resolve looks up a remapped Chrome ID and returns the originating client info.
// Removes the entry on success (one-shot).
func (r *Remapper) Resolve(remappedID int) (ClientType, int, chan Message, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, ok := r.pending[remappedID]
	if !ok {
		return 0, 0, nil, false
	}
	delete(r.pending, remappedID)
	return p.client, p.originalID, p.replyCh, true
}
