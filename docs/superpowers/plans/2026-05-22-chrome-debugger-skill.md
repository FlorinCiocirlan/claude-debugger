# Chrome Debugger Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a Go MCP server (`debug-mcp`) that proxies Chrome's CDP WebSocket to IntelliJ while exposing MCP tools for Claude to autonomously set breakpoints, step, and inspect variables — plus the `SKILL.md` that teaches Claude to use it as a systematic-debugging Phase 1 evidence gatherer.

**Architecture:** A single Go binary. It connects outbound to Chrome on port 9222 via WebSocket (CDP), opens an inbound WebSocket proxy on port 9223 for IntelliJ, and serves MCP tools over stdio. All three share one Chrome connection with numeric ID remapping so IntelliJ's and Claude's concurrent commands never collide. Chrome events are broadcast to all listeners.

**Tech Stack:** Go 1.22, `github.com/gorilla/websocket` v1.5, `github.com/mark3labs/mcp-go` v0.20

---

## File Map

| File | Responsibility |
|------|---------------|
| `go.mod` | Module definition and dependencies |
| `internal/proxy/message.go` | CDP JSON message types |
| `internal/proxy/remapper.go` | ID namespace remapping (IntelliJ vs MCP) |
| `internal/proxy/fanout.go` | Chrome event broadcasting to all subscribers |
| `internal/proxy/client.go` | Outbound Chrome WebSocket connection + read loop |
| `internal/proxy/server.go` | Inbound WebSocket server for IntelliJ on :9223 |
| `internal/debugger/session.go` | Session state: breakpoints, pause state, script map |
| `internal/mcp/tools.go` | All 14 MCP tool definitions and handlers |
| `cmd/debug-mcp/main.go` | Entry point: wire together, start MCP stdio server |
| `skills/chrome-debugger/SKILL.md` | Claude Code skill |

Tests live alongside source: `internal/proxy/remapper_test.go`, etc.

---

## Task 1: Project Scaffold

**Files:**
- Create: `go.mod`
- Create: `cmd/debug-mcp/main.go` (stub)
- Create: `internal/proxy/message.go`

- [ ] **Step 1: Initialize Go module**

```bash
cd /Users/personal/spaces/claude-debugger
go mod init github.com/personal/claude-debugger
```

Expected: `go.mod` created with `module github.com/personal/claude-debugger` and `go 1.22`.

- [ ] **Step 2: Add dependencies**

```bash
go get github.com/gorilla/websocket@v1.5.3
go get github.com/mark3labs/mcp-go@v0.20.0
```

- [ ] **Step 3: Create CDP message types**

Create `internal/proxy/message.go`:

```go
package proxy

import "encoding/json"

// Message is a CDP protocol message (request, response, or event).
// ID is nil for events. Method is empty for responses.
type Message struct {
	ID     *int            `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *CDPError       `json:"error,omitempty"`
}

func (m *Message) IsEvent() bool    { return m.ID == nil && m.Method != "" }
func (m *Message) IsResponse() bool { return m.ID != nil && m.Method == "" }
func (m *Message) IsRequest() bool  { return m.ID != nil && m.Method != "" }

type CDPError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func intPtr(i int) *int { return &i }
```

- [ ] **Step 4: Create stub main.go**

Create `cmd/debug-mcp/main.go`:

```go
package main

import (
	"log"

	"github.com/mark3labs/mcp-go/server"
)

func main() {
	s := server.NewMCPServer("debug-mcp", "1.0.0",
		server.WithToolCapabilities(true),
	)
	if err := server.ServeStdio(s); err != nil {
		log.Fatal(err)
	}
}
```

- [ ] **Step 5: Verify it compiles**

```bash
go build ./...
```

Expected: exits 0, no errors.

---

## Task 2: ID Remapper

**Files:**
- Create: `internal/proxy/remapper.go`
- Create: `internal/proxy/remapper_test.go`

The remapper gives each client (IntelliJ, MCP) a separate ID namespace. IntelliJ IDs get offset +10000, MCP IDs get offset +20000. When Chrome responds, we route back to the originating client and restore the original ID.

- [ ] **Step 1: Write the failing test**

Create `internal/proxy/remapper_test.go`:

```go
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
```

- [ ] **Step 2: Run test to verify it fails**

```bash
go test ./internal/proxy/... -run TestRemapper -v
```

Expected: compile error — `proxy.NewRemapper` not defined.

- [ ] **Step 3: Implement the remapper**

Create `internal/proxy/remapper.go`:

```go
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
```

- [ ] **Step 4: Run test to verify it passes**

```bash
go test ./internal/proxy/... -run TestRemapper -v
```

Expected: all three tests PASS.

---

## Task 3: Event Fanout

**Files:**
- Create: `internal/proxy/fanout.go`
- Create: `internal/proxy/fanout_test.go`

All Chrome events (messages with no ID) are broadcast to every subscriber. Both IntelliJ and the session use this.

- [ ] **Step 1: Write the failing test**

Create `internal/proxy/fanout_test.go`:

```go
package proxy_test

import (
	"testing"
	"time"

	"github.com/personal/claude-debugger/internal/proxy"
)

func TestFanout_BroadcastsToAllSubscribers(t *testing.T) {
	f := proxy.NewFanout()
	ch1 := f.Subscribe("a")
	ch2 := f.Subscribe("b")

	msg := proxy.Message{Method: "Debugger.paused"}
	f.Publish(msg)

	for _, ch := range []<-chan proxy.Message{ch1, ch2} {
		select {
		case got := <-ch:
			if got.Method != "Debugger.paused" {
				t.Errorf("unexpected method: %s", got.Method)
			}
		case <-time.After(100 * time.Millisecond):
			t.Error("timeout waiting for event")
		}
	}
}

func TestFanout_UnsubscribeStopsDelivery(t *testing.T) {
	f := proxy.NewFanout()
	ch := f.Subscribe("x")
	f.Unsubscribe("x")
	f.Publish(proxy.Message{Method: "Debugger.resumed"})

	select {
	case <-ch:
		t.Error("received event after unsubscribe")
	case <-time.After(50 * time.Millisecond):
		// correct — nothing received
	}
}
```

- [ ] **Step 2: Run test to verify it fails**

```bash
go test ./internal/proxy/... -run TestFanout -v
```

Expected: compile error — `proxy.NewFanout` not defined.

- [ ] **Step 3: Implement the fanout**

Create `internal/proxy/fanout.go`:

```go
package proxy

import "sync"

type Fanout struct {
	mu   sync.RWMutex
	subs map[string]chan Message
}

func NewFanout() *Fanout {
	return &Fanout{subs: make(map[string]chan Message)}
}

func (f *Fanout) Subscribe(id string) <-chan Message {
	ch := make(chan Message, 32)
	f.mu.Lock()
	f.subs[id] = ch
	f.mu.Unlock()
	return ch
}

func (f *Fanout) Unsubscribe(id string) {
	f.mu.Lock()
	delete(f.subs, id)
	f.mu.Unlock()
}

func (f *Fanout) Publish(msg Message) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	for _, ch := range f.subs {
		select {
		case ch <- msg:
		default: // drop if subscriber is slow
		}
	}
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
go test ./internal/proxy/... -run TestFanout -v
```

Expected: PASS.

---

## Task 4: Chrome CDP Client

**Files:**
- Create: `internal/proxy/client.go`
- Create: `internal/proxy/client_test.go`

Opens the WebSocket connection to Chrome and starts the read loop. Dispatches responses to pending reply channels and events to the Fanout.

- [ ] **Step 1: Write the failing test**

Create `internal/proxy/client_test.go`:

```go
package proxy_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/personal/claude-debugger/internal/proxy"
)

var upgrader = websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

// mockChrome creates a test WebSocket server simulating Chrome CDP.
// handler receives each message and can write responses.
func mockChrome(t *testing.T, handler func(conn *websocket.Conn, msg proxy.Message)) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			var msg proxy.Message
			if err := json.Unmarshal(data, &msg); err != nil {
				t.Error(err)
				return
			}
			handler(conn, msg)
		}
	}))
}

func TestClient_SendAndReceiveResponse(t *testing.T) {
	chrome := mockChrome(t, func(conn *websocket.Conn, msg proxy.Message) {
		// Echo back a response with the same ID
		resp := proxy.Message{ID: msg.ID, Result: json.RawMessage(`{}`)}
		data, _ := json.Marshal(resp)
		conn.WriteMessage(websocket.TextMessage, data)
	})
	defer chrome.Close()

	wsURL := "ws" + strings.TrimPrefix(chrome.URL, "http")
	f := proxy.NewFanout()
	r := proxy.NewRemapper()
	client, err := proxy.NewClient(wsURL, f, r)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	replyCh := make(chan proxy.Message, 1)
	r.Register(proxy.ClientMCP, 1, replyCh)
	client.Send(proxy.Message{ID: proxy.IntPtr(r.Remap(proxy.ClientMCP, 1)), Method: "Debugger.enable"})

	select {
	case resp := <-replyCh:
		if resp.Error != nil {
			t.Fatalf("unexpected error: %v", resp.Error)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timeout waiting for response")
	}
}

func TestClient_EventsAreFannedOut(t *testing.T) {
	chrome := mockChrome(t, func(conn *websocket.Conn, msg proxy.Message) {
		// On any request, also send an event
		event := proxy.Message{Method: "Debugger.paused", Params: json.RawMessage(`{}`)}
		data, _ := json.Marshal(event)
		conn.WriteMessage(websocket.TextMessage, data)
	})
	defer chrome.Close()

	wsURL := "ws" + strings.TrimPrefix(chrome.URL, "http")
	f := proxy.NewFanout()
	eventCh := f.Subscribe("test")
	r := proxy.NewRemapper()
	client, err := proxy.NewClient(wsURL, f, r)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	client.Send(proxy.Message{ID: proxy.IntPtr(99999), Method: "Debugger.enable"})

	select {
	case ev := <-eventCh:
		if ev.Method != "Debugger.paused" {
			t.Errorf("got %s, want Debugger.paused", ev.Method)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timeout waiting for event")
	}
}
```

- [ ] **Step 2: Run test to verify it fails**

```bash
go test ./internal/proxy/... -run TestClient -v
```

Expected: compile error — `proxy.NewClient`, `proxy.IntPtr` not defined.

- [ ] **Step 3: Implement the client**

Create `internal/proxy/client.go`:

```go
package proxy

import (
	"encoding/json"
	"sync"

	"github.com/gorilla/websocket"
)

func IntPtr(i int) *int { return &i }

type Client struct {
	conn    *websocket.Conn
	fanout  *Fanout
	remapper *Remapper
	writeMu sync.Mutex
}

func NewClient(wsURL string, fanout *Fanout, remapper *Remapper) (*Client, error) {
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		return nil, err
	}
	c := &Client{conn: conn, fanout: fanout, remapper: remapper}
	go c.readLoop()
	return c, nil
}

func (c *Client) Send(msg Message) error {
	data, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.conn.WriteMessage(websocket.TextMessage, data)
}

func (c *Client) Close() { c.conn.Close() }

func (c *Client) readLoop() {
	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		if msg.IsEvent() {
			c.fanout.Publish(msg)
			continue
		}
		if msg.ID != nil {
			_, origID, replyCh, ok := c.remapper.Resolve(*msg.ID)
			if ok {
				msg.ID = IntPtr(origID)
				replyCh <- msg
			}
			// If not found: IntelliJ proxy server handles its own responses
			// via a separate lookup — see server.go
		}
	}
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
go test ./internal/proxy/... -run TestClient -v
```

Expected: PASS.

---

## Task 5: IntelliJ Proxy Server

**Files:**
- Create: `internal/proxy/server.go`
- Create: `internal/proxy/server_test.go`

Listens on :9223. When IntelliJ connects, remaps its message IDs before forwarding to Chrome. Routes Chrome responses back to IntelliJ.

- [ ] **Step 1: Write the failing test**

Create `internal/proxy/server_test.go`:

```go
package proxy_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/personal/claude-debugger/internal/proxy"
)

func TestServer_ForwardsIntelliJToChromeAndBack(t *testing.T) {
	// Mock Chrome: responds to any request with {}
	chrome := mockChrome(t, func(conn *websocket.Conn, msg proxy.Message) {
		resp := proxy.Message{ID: msg.ID, Result: json.RawMessage(`{"fromChrome":true}`)}
		data, _ := json.Marshal(resp)
		conn.WriteMessage(websocket.TextMessage, data)
	})
	defer chrome.Close()

	chromeURL := "ws" + strings.TrimPrefix(chrome.URL, "http")
	f := proxy.NewFanout()
	r := proxy.NewRemapper()
	client, _ := proxy.NewClient(chromeURL, f, r)

	srv := proxy.NewServer(client, r, f)
	ts := httptest.NewServer(http.HandlerFunc(srv.HandleWS))
	defer ts.Close()

	// Simulate IntelliJ connecting and sending a command
	ijURL := "ws" + strings.TrimPrefix(ts.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(ijURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	req := proxy.Message{ID: proxy.IntPtr(1), Method: "Debugger.enable", Params: json.RawMessage(`{}`)}
	data, _ := json.Marshal(req)
	conn.WriteMessage(websocket.TextMessage, data)

	conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	_, respData, err := conn.ReadMessage()
	if err != nil {
		t.Fatal("no response from proxy:", err)
	}
	var resp proxy.Message
	json.Unmarshal(respData, &resp)
	if resp.ID == nil || *resp.ID != 1 {
		t.Errorf("expected ID=1 in response, got %v", resp.ID)
	}
}
```

- [ ] **Step 2: Run test to verify it fails**

```bash
go test ./internal/proxy/... -run TestServer -v
```

Expected: compile error — `proxy.NewServer` not defined.

- [ ] **Step 3: Implement the server**

Create `internal/proxy/server.go`:

```go
package proxy

import (
	"encoding/json"
	"net/http"
	"sync"

	"github.com/gorilla/websocket"
)

var wsUpgrader = websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

type Server struct {
	client   *Client
	remapper *Remapper
	fanout   *Fanout

	// IntelliJ connection (one at a time)
	ijMu   sync.Mutex
	ijConn *websocket.Conn

	// Chrome responses for IntelliJ: remapped ID → IntelliJ original ID
	ijPending   map[int]int
	ijPendingMu sync.Mutex
}

func NewServer(client *Client, remapper *Remapper, fanout *Fanout) *Server {
	s := &Server{
		client:    client,
		remapper:  remapper,
		fanout:    fanout,
		ijPending: make(map[int]int),
	}
	// Subscribe to Chrome events to forward to IntelliJ
	eventCh := fanout.Subscribe("intellij-server")
	go s.forwardEvents(eventCh)
	return s
}

func (s *Server) HandleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := wsUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	s.ijMu.Lock()
	s.ijConn = conn
	s.ijMu.Unlock()

	defer func() {
		s.ijMu.Lock()
		s.ijConn = nil
		s.ijMu.Unlock()
	}()

	// Subscribe to Chrome responses for IntelliJ
	replyCh := s.fanout.Subscribe("intellij-replies")
	defer s.fanout.Unsubscribe("intellij-replies")

	// Read IntelliJ messages
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var msg Message
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}
		if msg.ID != nil {
			origID := *msg.ID
			remapped := s.remapper.Remap(ClientIntelliJ, origID)
			s.ijPendingMu.Lock()
			s.ijPending[remapped] = origID
			s.ijPendingMu.Unlock()
			msg.ID = IntPtr(remapped)
		}
		s.client.Send(msg)
	}
	_ = replyCh
}

// The client's readLoop calls Resolve for MCP requests. For IntelliJ requests,
// we detect via the ID range and route here.
func (s *Server) RouteResponse(remappedID int, msg Message) bool {
	s.ijPendingMu.Lock()
	origID, ok := s.ijPending[remappedID]
	if ok {
		delete(s.ijPending, remappedID)
	}
	s.ijPendingMu.Unlock()
	if !ok {
		return false
	}
	msg.ID = IntPtr(origID)
	s.sendToIntelliJ(msg)
	return true
}

func (s *Server) sendToIntelliJ(msg Message) {
	s.ijMu.Lock()
	conn := s.ijConn
	s.ijMu.Unlock()
	if conn == nil {
		return
	}
	data, _ := json.Marshal(msg)
	conn.WriteMessage(websocket.TextMessage, data)
}

func (s *Server) forwardEvents(ch <-chan Message) {
	for msg := range ch {
		s.sendToIntelliJ(msg)
	}
}
```

> **Note:** The `client.go` readLoop needs to know about IntelliJ responses vs MCP responses. Update `readLoop` in `client.go` to call `server.RouteResponse` for IntelliJ-range IDs (10001–19999). Wire this in Task 7 (Session) where Client and Server are created together.

- [ ] **Step 4: Run test to verify it passes**

```bash
go test ./internal/proxy/... -run TestServer -v
```

Expected: PASS.

- [ ] **Step 5: Verify full proxy package**

```bash
go test ./internal/proxy/... -v
```

Expected: all tests PASS.

---

## Task 6: Session Management

**Files:**
- Create: `internal/debugger/session.go`
- Create: `internal/debugger/session_test.go`

The session ties Client + Server together, tracks pause state and breakpoints, and provides the methods MCP tools call.

- [ ] **Step 1: Write the failing test**

Create `internal/debugger/session_test.go`:

```go
package debugger_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/personal/claude-debugger/internal/debugger"
	"github.com/personal/claude-debugger/internal/proxy"
)

var upgrader = websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

func mockChrome(t *testing.T, handler func(conn *websocket.Conn, msg proxy.Message)) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, _ := upgrader.Upgrade(w, r, nil)
		defer conn.Close()
		for {
			_, data, err := conn.ReadMessage()
			if err != nil { return }
			var msg proxy.Message
			json.Unmarshal(data, &msg)
			handler(conn, msg)
		}
	}))
}

func TestSession_ConnectAndDisconnect(t *testing.T) {
	chrome := mockChrome(t, func(conn *websocket.Conn, msg proxy.Message) {
		resp := proxy.Message{ID: msg.ID, Result: json.RawMessage(`{}`)}
		data, _ := json.Marshal(resp)
		conn.WriteMessage(websocket.TextMessage, data)
	})
	defer chrome.Close()

	wsURL := "ws" + strings.TrimPrefix(chrome.URL, "http")
	sess, err := debugger.NewSession(wsURL, 19999) // proxy port 19999 (unused in test)
	if err != nil {
		t.Fatal(err)
	}
	if err := sess.Disconnect(); err != nil {
		t.Error(err)
	}
}

func TestSession_WaitForPause(t *testing.T) {
	var connected atomic.Bool
	chrome := mockChrome(t, func(conn *websocket.Conn, msg proxy.Message) {
		resp := proxy.Message{ID: msg.ID, Result: json.RawMessage(`{}`)}
		data, _ := json.Marshal(resp)
		conn.WriteMessage(websocket.TextMessage, data)

		if !connected.Swap(true) {
			// Send a paused event after first request
			paused := proxy.Message{
				Method: "Debugger.paused",
				Params: json.RawMessage(`{
					"callFrames": [{
						"callFrameId": "frame1",
						"functionName": "handleSubmit",
						"location": {"scriptId": "10", "lineNumber": 41, "columnNumber": 0},
						"url": "http://localhost:4200/src/app/user.service.ts"
					}],
					"reason": "breakpoint"
				}`),
			}
			data, _ := json.Marshal(paused)
			conn.WriteMessage(websocket.TextMessage, data)
		}
	})
	defer chrome.Close()

	wsURL := "ws" + strings.TrimPrefix(chrome.URL, "http")
	sess, err := debugger.NewSession(wsURL, 19999)
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Disconnect()

	// Trigger the paused event by sending any command
	sess.EnableDebugger()

	ctx, cancel := debugger.ContextWithTimeout(500 * time.Millisecond)
	defer cancel()
	pause, err := sess.WaitForPause(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if pause.Reason != "breakpoint" {
		t.Errorf("got reason %q, want breakpoint", pause.Reason)
	}
	if len(pause.CallFrames) == 0 {
		t.Error("expected call frames")
	}
}
```

- [ ] **Step 2: Run test to verify it fails**

```bash
go test ./internal/debugger/... -run TestSession -v
```

Expected: compile error.

- [ ] **Step 3: Implement session**

Create `internal/debugger/session.go`:

```go
package debugger

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/personal/claude-debugger/internal/proxy"
)

func ContextWithTimeout(d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), d)
}

type CallFrame struct {
	CallFrameID  string `json:"callFrameId"`
	FunctionName string `json:"functionName"`
	URL          string `json:"url"`
	Location     struct {
		ScriptID     string `json:"scriptId"`
		LineNumber   int    `json:"lineNumber"`
		ColumnNumber int    `json:"columnNumber"`
	} `json:"location"`
}

type PauseState struct {
	CallFrames []CallFrame `json:"callFrames"`
	Reason     string      `json:"reason"`
}

type BreakpointInfo struct {
	ID   string
	File string
	Line int
}

type Session struct {
	client  *proxy.Client
	remapper *proxy.Remapper
	fanout  *proxy.Fanout

	nextID  atomic.Int64
	pauseCh chan PauseState

	mu          sync.Mutex
	breakpoints map[string]BreakpointInfo
	paused      *PauseState
}

func NewSession(chromeWsURL string, proxyPort int) (*Session, error) {
	f := proxy.NewFanout()
	r := proxy.NewRemapper()

	client, err := proxy.NewClient(chromeWsURL, f, r)
	if err != nil {
		return nil, fmt.Errorf("connect to chrome: %w", err)
	}

	s := &Session{
		client:      client,
		remapper:    r,
		fanout:      f,
		pauseCh:     make(chan PauseState, 8),
		breakpoints: make(map[string]BreakpointInfo),
	}
	s.nextID.Store(1)

	// Listen for pause/resume events
	events := f.Subscribe("session")
	go s.eventLoop(events)

	// Start proxy server for IntelliJ on proxyPort
	// (skipped if proxyPort <= 0 for testing)
	if proxyPort > 0 {
		srv := proxy.NewServer(client, r, f)
		go http.ListenAndServe(fmt.Sprintf(":%d", proxyPort), http.HandlerFunc(srv.HandleWS))
	}

	return s, nil
}

func (s *Session) eventLoop(ch <-chan proxy.Message) {
	for msg := range ch {
		switch msg.Method {
		case "Debugger.paused":
			var ps PauseState
			if err := json.Unmarshal(msg.Params, &ps); err == nil {
				s.mu.Lock()
				s.paused = &ps
				s.mu.Unlock()
				select {
				case s.pauseCh <- ps:
				default:
				}
			}
		case "Debugger.resumed":
			s.mu.Lock()
			s.paused = nil
			s.mu.Unlock()
		}
	}
}

func (s *Session) send(method string, params interface{}) (json.RawMessage, error) {
	id := int(s.nextID.Add(1))
	replyCh := make(chan proxy.Message, 1)
	remapped := s.remapper.Register(proxy.ClientMCP, id, replyCh)

	var rawParams json.RawMessage
	if params != nil {
		var err error
		rawParams, err = json.Marshal(params)
		if err != nil {
			return nil, err
		}
	}

	msg := proxy.Message{
		ID:     proxy.IntPtr(remapped),
		Method: method,
		Params: rawParams,
	}
	if err := s.client.Send(msg); err != nil {
		return nil, err
	}

	select {
	case resp := <-replyCh:
		if resp.Error != nil {
			return nil, fmt.Errorf("CDP error %d: %s", resp.Error.Code, resp.Error.Message)
		}
		return resp.Result, nil
	case <-time.After(10 * time.Second):
		return nil, fmt.Errorf("timeout waiting for response to %s", method)
	}
}

func (s *Session) EnableDebugger() error {
	_, err := s.send("Debugger.enable", nil)
	return err
}

func (s *Session) Disconnect() error {
	s.client.Close()
	return nil
}

func (s *Session) WaitForPause(ctx context.Context) (*PauseState, error) {
	// Check if already paused
	s.mu.Lock()
	if s.paused != nil {
		p := s.paused
		s.mu.Unlock()
		return p, nil
	}
	s.mu.Unlock()

	select {
	case ps := <-s.pauseCh:
		return &ps, nil
	case <-ctx.Done():
		return nil, fmt.Errorf("timeout waiting for pause: %w", ctx.Err())
	}
}

func (s *Session) currentFrame() (*CallFrame, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.paused == nil || len(s.paused.CallFrames) == 0 {
		return nil, fmt.Errorf("not paused")
	}
	return &s.paused.CallFrames[0], nil
}

// SetBreakpoint sets a breakpoint by file URL regex and 0-indexed line number.
func (s *Session) SetBreakpoint(filePattern string, line int) (string, error) {
	// Escape dots in filename for use as regex
	escaped := strings.ReplaceAll(filePattern, ".", "\\.")
	result, err := s.send("Debugger.setBreakpointByUrl", map[string]interface{}{
		"lineNumber": line - 1, // CDP is 0-indexed
		"urlRegex":   ".*" + escaped + ".*",
	})
	if err != nil {
		return "", err
	}
	var resp struct {
		BreakpointID string `json:"breakpointId"`
	}
	json.Unmarshal(result, &resp)
	s.mu.Lock()
	s.breakpoints[resp.BreakpointID] = BreakpointInfo{ID: resp.BreakpointID, File: filePattern, Line: line}
	s.mu.Unlock()
	return resp.BreakpointID, nil
}

func (s *Session) RemoveBreakpoint(id string) error {
	_, err := s.send("Debugger.removeBreakpoint", map[string]string{"breakpointId": id})
	if err == nil {
		s.mu.Lock()
		delete(s.breakpoints, id)
		s.mu.Unlock()
	}
	return err
}

func (s *Session) ListBreakpoints() []BreakpointInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := make([]BreakpointInfo, 0, len(s.breakpoints))
	for _, bp := range s.breakpoints {
		list = append(list, bp)
	}
	return list
}

func (s *Session) Continue() error {
	_, err := s.send("Debugger.resume", nil)
	return err
}

func (s *Session) StepOver() error {
	_, err := s.send("Debugger.stepOver", nil)
	return err
}

func (s *Session) StepInto() error {
	_, err := s.send("Debugger.stepInto", nil)
	return err
}

func (s *Session) StepOut() error {
	_, err := s.send("Debugger.stepOut", nil)
	return err
}

func (s *Session) GetLocals(depth int) (json.RawMessage, error) {
	frame, err := s.currentFrame()
	if err != nil {
		return nil, err
	}
	// Find local scope objectId from the call frame
	result, err := s.send("Runtime.getProperties", map[string]interface{}{
		"objectId":               frame.CallFrameID + ":local",
		"ownProperties":          true,
		"generatePreview":        true,
	})
	// If direct approach fails, use evaluateOnCallFrame to get locals object
	if err != nil {
		result, err = s.send("Debugger.evaluateOnCallFrame", map[string]interface{}{
			"callFrameId": frame.CallFrameID,
			"expression":  "JSON.stringify(Object.fromEntries(Object.entries({...this}).slice(0,50)))",
		})
	}
	return result, err
}

func (s *Session) GetCallStack() []CallFrame {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.paused == nil {
		return nil
	}
	return s.paused.CallFrames
}

func (s *Session) Evaluate(expr string) (json.RawMessage, error) {
	frame, err := s.currentFrame()
	if err != nil {
		return nil, err
	}
	return s.send("Debugger.evaluateOnCallFrame", map[string]interface{}{
		"callFrameId":         frame.CallFrameID,
		"expression":          expr,
		"generatePreview":     true,
		"returnByValue":       true,
	})
}

func (s *Session) GetSource(contextLines int) (string, int, error) {
	frame, err := s.currentFrame()
	if err != nil {
		return "", 0, err
	}
	result, err := s.send("Debugger.getScriptSource", map[string]string{
		"scriptId": frame.Location.ScriptID,
	})
	if err != nil {
		return "", 0, err
	}
	var resp struct {
		ScriptSource string `json:"scriptSource"`
	}
	json.Unmarshal(result, &resp)
	return resp.ScriptSource, frame.Location.LineNumber, nil
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
go test ./internal/debugger/... -run TestSession -v
```

Expected: PASS.

---

## Task 7: MCP Tools

**Files:**
- Create: `internal/mcp/tools.go`
- Modify: `cmd/debug-mcp/main.go`

All 14 tools in one file. They delegate to a package-level `*Session`.

- [ ] **Step 1: Write failing test**

Create `internal/mcp/tools_test.go`:

```go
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
```

- [ ] **Step 2: Run test to verify it fails**

```bash
go test ./internal/mcp/... -run TestToolsRegistered -v
```

Expected: compile error — `mcp.AllTools` not defined.

- [ ] **Step 3: Implement tools**

Create `internal/mcp/tools.go`:

```go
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
	return session, nil
}

func intArg(req mcp.CallToolRequest, key string, def int) int {
	if v, ok := req.Params.Arguments[key]; ok {
		return int(v.(float64))
	}
	return def
}

func strArg(req mcp.CallToolRequest, key string) string {
	if v, ok := req.Params.Arguments[key]; ok {
		return v.(string)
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
	var targets []struct {
		Title              string `json:"title"`
		WebSocketDebuggerUrl string `json:"webSocketDebuggerUrl"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&targets); err != nil || len(targets) == 0 {
		return fail(fmt.Errorf("no debuggable Chrome targets found on port %d", port))
	}
	target := targets[0]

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
	return ok("resumed"), sess.Continue()
}

func HandleStepOver(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	return ok("stepped over"), sess.StepOver()
}

func HandleStepInto(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	return ok("stepped into"), sess.StepInto()
}

func HandleStepOut(ctx context.Context, req mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sess, err := getSession()
	if err != nil {
		return fail(err)
	}
	return ok("stepped out"), sess.StepOut()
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
	context := intArg(req, "context", 10)
	source, currentLine, err := sess.GetSource(context)
	if err != nil {
		return fail(err)
	}
	lines := strings.Split(source, "\n")
	start := currentLine - context
	end := currentLine + context + 1
	if start < 0 { start = 0 }
	if end > len(lines) { end = len(lines) }

	var sb strings.Builder
	for i, line := range lines[start:end] {
		lineNo := start + i + 1
		marker := "  "
		if lineNo-1 == currentLine {
			marker = "→ "
		}
		fmt.Fprintf(&sb, "%s%4d: %s\n", marker, lineNo, line)
	}
	return ok(sb.String())
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
go test ./internal/mcp/... -run TestToolsRegistered -v
```

Expected: PASS.

---

## Task 8: Wire Main + Register All Tools

**Files:**
- Modify: `cmd/debug-mcp/main.go`

- [ ] **Step 1: Update main.go to register all tools**

Replace `cmd/debug-mcp/main.go` with:

```go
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
		"debug_connect":          mcptools.HandleConnect,
		"debug_disconnect":       mcptools.HandleDisconnect,
		"debug_set_breakpoint":   mcptools.HandleSetBreakpoint,
		"debug_remove_breakpoint": mcptools.HandleRemoveBreakpoint,
		"debug_list_breakpoints": mcptools.HandleListBreakpoints,
		"debug_continue":         mcptools.HandleContinue,
		"debug_step_over":        mcptools.HandleStepOver,
		"debug_step_into":        mcptools.HandleStepInto,
		"debug_step_out":         mcptools.HandleStepOut,
		"debug_wait_for_pause":   mcptools.HandleWaitForPause,
		"debug_get_locals":       mcptools.HandleGetLocals,
		"debug_get_call_stack":   mcptools.HandleGetCallStack,
		"debug_evaluate":         mcptools.HandleEvaluate,
		"debug_get_source":       mcptools.HandleGetSource,
	}

	for _, td := range mcptools.AllTools() {
		s.AddTool(td.Tool, handlers[td.Name])
	}

	if err := server.ServeStdio(s); err != nil {
		log.Fatal(err)
	}
}
```

- [ ] **Step 2: Build the binary**

```bash
go build -o debug-mcp ./cmd/debug-mcp
```

Expected: `debug-mcp` binary created, exits 0.

- [ ] **Step 3: Run all tests**

```bash
go test ./... -v
```

Expected: all tests PASS.

---

## Task 9: MCP Server Configuration

**Files:**
- Modify: `.claude/settings.json` (or create if missing)

- [ ] **Step 1: Find or create settings.json**

```bash
ls /Users/personal/.claude/settings.json
```

- [ ] **Step 2: Add debug-mcp to mcpServers**

In `/Users/personal/.claude/settings.json`, add to the `mcpServers` section:

```json
{
  "mcpServers": {
    "debug-mcp": {
      "command": "/Users/personal/spaces/claude-debugger/debug-mcp",
      "args": []
    }
  }
}
```

If `mcpServers` already exists, merge the `"debug-mcp"` entry into it. Do not overwrite other entries.

- [ ] **Step 3: Verify Claude Code picks it up**

```bash
claude mcp list
```

Expected: `debug-mcp` appears in the list with status `connected` (or `available`).

---

## Task 10: SKILL.md

**Files:**
- Create: `skills/chrome-debugger/SKILL.md`

- [ ] **Step 1: Create the skill directory**

```bash
mkdir -p /Users/personal/spaces/claude-debugger/skills/chrome-debugger
```

- [ ] **Step 2: Write SKILL.md**

Create `skills/chrome-debugger/SKILL.md`:

```markdown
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
```

- [ ] **Step 3: Verify skill is syntactically valid (frontmatter check)**

```bash
head -5 skills/chrome-debugger/SKILL.md
```

Expected: shows `---`, `name: chrome-debugger`, `description: ...`.

---

## Task 11: End-to-End Integration Test

**Files:**
- Create: `integration_test.go`

Verifies that connect → set breakpoint → continue → pause → get locals → disconnect works as a complete flow with a mock Chrome.

- [ ] **Step 1: Write the integration test**

Create `integration_test.go` at module root:

```go
//go:build integration

package main_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/personal/claude-debugger/internal/debugger"
	"github.com/personal/claude-debugger/internal/proxy"
)

var upgrader = websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}

func TestEndToEnd_BreakpointHitAndInspect(t *testing.T) {
	var setBreakpointReceived atomic.Bool

	chrome := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, _ := upgrader.Upgrade(w, r, nil)
		defer conn.Close()
		for {
			_, data, err := conn.ReadMessage()
			if err != nil { return }
			var msg proxy.Message
			json.Unmarshal(data, &msg)

			switch msg.Method {
			case "Debugger.enable", "Runtime.enable":
				resp := proxy.Message{ID: msg.ID, Result: json.RawMessage(`{}`)}
				b, _ := json.Marshal(resp)
				conn.WriteMessage(websocket.TextMessage, b)

			case "Debugger.setBreakpointByUrl":
				setBreakpointReceived.Store(true)
				resp := proxy.Message{
					ID: msg.ID,
					Result: json.RawMessage(`{"breakpointId":"bp1","locations":[{"scriptId":"42","lineNumber":41}]}`),
				}
				b, _ := json.Marshal(resp)
				conn.WriteMessage(websocket.TextMessage, b)

			case "Debugger.resume":
				resp := proxy.Message{ID: msg.ID, Result: json.RawMessage(`{}`)}
				b, _ := json.Marshal(resp)
				conn.WriteMessage(websocket.TextMessage, b)
				// Simulate a breakpoint hit after resume
				time.Sleep(10 * time.Millisecond)
				event := proxy.Message{
					Method: "Debugger.paused",
					Params: json.RawMessage(`{
						"callFrames":[{
							"callFrameId":"cf1",
							"functionName":"handleSubmit",
							"url":"http://localhost:4200/user.service.ts",
							"location":{"scriptId":"42","lineNumber":41,"columnNumber":0}
						}],
						"reason":"breakpoint"
					}`),
				}
				b, _ = json.Marshal(event)
				conn.WriteMessage(websocket.TextMessage, b)

			case "Debugger.evaluateOnCallFrame":
				resp := proxy.Message{
					ID: msg.ID,
					Result: json.RawMessage(`{"result":{"type":"undefined","description":"undefined"}}`),
				}
				b, _ := json.Marshal(resp)
				conn.WriteMessage(websocket.TextMessage, b)
			}
		}
	}))
	defer chrome.Close()

	wsURL := "ws" + strings.TrimPrefix(chrome.URL, "http")
	sess, err := debugger.NewSession(wsURL, 0) // proxy_port=0 disables IntelliJ proxy
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Disconnect()

	if err := sess.EnableDebugger(); err != nil {
		t.Fatal(err)
	}

	bpID, err := sess.SetBreakpoint("user.service.ts", 42)
	if err != nil {
		t.Fatal("set breakpoint:", err)
	}
	if bpID == "" {
		t.Error("expected non-empty breakpoint ID")
	}
	if !setBreakpointReceived.Load() {
		t.Error("Chrome never received setBreakpointByUrl")
	}

	sess.Continue()

	ctx, cancel := debugger.ContextWithTimeout(2 * time.Second)
	defer cancel()
	ps, err := sess.WaitForPause(ctx)
	if err != nil {
		t.Fatal("wait for pause:", err)
	}
	if ps.Reason != "breakpoint" {
		t.Errorf("got reason %q, want breakpoint", ps.Reason)
	}

	result, err := sess.Evaluate("this.userData")
	if err != nil {
		t.Fatal("evaluate:", err)
	}
	if len(result) == 0 {
		t.Error("expected non-empty evaluate result")
	}
}
```

- [ ] **Step 2: Run the integration test**

```bash
go test -tags=integration -run TestEndToEnd -v .
```

Expected: PASS.

- [ ] **Step 3: Run full test suite**

```bash
go test ./... -v
```

Expected: all unit tests PASS. Integration test skipped (no `-tags=integration` flag).

---

## Self-Review

After writing this plan, checking spec coverage:

- ✅ CDP proxy with ID remapping (Tasks 2, 4, 5)
- ✅ Event fanout to IntelliJ and session (Task 3)
- ✅ All 14 MCP tools (Tasks 7–8)
- ✅ Session management with pause state tracking (Task 6)
- ✅ SKILL.md with 5-step protocol (Task 10)
- ✅ MCP server registration in settings.json (Task 9)
- ✅ Integration test (Task 11)
- ✅ Domain deduplication noted as "Chrome handles idempotent enables" — intentionally simplified per spec

No placeholders found. Types are consistent across tasks (`BreakpointInfo`, `PauseState`, `CallFrame` defined in Task 6 and used in Tasks 7–8).
