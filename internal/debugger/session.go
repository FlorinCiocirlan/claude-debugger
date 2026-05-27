package debugger

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/personal/claude-debugger/internal/proxy"
)

func ContextWithTimeout(d time.Duration) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), d)
}

type Scope struct {
	Type   string `json:"type"`
	Object struct {
		ObjectID string `json:"objectId"`
	} `json:"object"`
}

type CallFrame struct {
	CallFrameID  string  `json:"callFrameId"`
	FunctionName string  `json:"functionName"`
	URL          string  `json:"url"`
	ScopeChain   []Scope `json:"scopeChain"`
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
	client   *proxy.Client
	remapper *proxy.Remapper
	fanout   *proxy.Fanout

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

	// Start proxy server for IntelliJ on proxyPort (skip if 0)
	if proxyPort > 0 {
		srv := proxy.NewServer(client, r, f)
		// Enable HTTP /json discovery forwarding so IntelliJ's
		// "Attach to Node.js/Chrome" can discover the target. Derive Chrome's
		// HTTP base from the WebSocket URL we connected to.
		if u, err := url.Parse(chromeWsURL); err == nil && u.Host != "" {
			httpScheme := "http"
			if u.Scheme == "wss" {
				httpScheme = "https"
			}
			chromeHTTPBase := httpScheme + "://" + u.Host
			proxyHostPort := fmt.Sprintf("localhost:%d", proxyPort)
			srv.SetHTTPProxy(chromeHTTPBase, u.Host, proxyHostPort)
		}
		go func() {
			if err := http.ListenAndServe(fmt.Sprintf(":%d", proxyPort), srv); err != nil {
				log.Printf("IntelliJ proxy server error on :%d: %v", proxyPort, err)
			}
		}()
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

// SetBreakpoint sets a breakpoint by file URL pattern and 1-indexed line number.
func (s *Session) SetBreakpoint(filePattern string, line int) (string, error) {
	// Escape all regex metacharacters in filename for use as regex
	escaped := regexp.QuoteMeta(filePattern)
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
	if err := json.Unmarshal(result, &resp); err != nil {
		return "", fmt.Errorf("parse setBreakpoint response: %w", err)
	}
	if resp.BreakpointID == "" {
		return "", fmt.Errorf("Chrome returned empty breakpoint ID for %s:%d", filePattern, line)
	}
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
	s.mu.Lock()
	if s.paused == nil || len(s.paused.CallFrames) == 0 {
		s.mu.Unlock()
		return nil, fmt.Errorf("not paused")
	}
	frame := s.paused.CallFrames[0]
	s.mu.Unlock()

	// Find the local scope in the scope chain
	for _, scope := range frame.ScopeChain {
		if scope.Type == "local" && scope.Object.ObjectID != "" {
			return s.send("Runtime.getProperties", map[string]interface{}{
				"objectId":               scope.Object.ObjectID,
				"ownProperties":          true,
				"generatePreview":        true,
				"accessorPropertiesOnly": false,
			})
		}
	}

	// Fallback: no local scope found (e.g. top-level code) — return empty
	return json.RawMessage(`{"result":[]}`), nil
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
	raw, err := s.send("Debugger.evaluateOnCallFrame", map[string]interface{}{
		"callFrameId":     frame.CallFrameID,
		"expression":      expr,
		"generatePreview": true,
		"returnByValue":   true,
	})
	if err != nil {
		return nil, err
	}
	// Unwrap the CDP envelope: {"result":{...},"exceptionDetails":{...}}
	var envelope struct {
		Result           json.RawMessage `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return raw, nil // return as-is if we can't parse
	}
	if envelope.ExceptionDetails != nil {
		return nil, fmt.Errorf("JS exception: %s", envelope.ExceptionDetails.Text)
	}
	return envelope.Result, nil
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
	if err := json.Unmarshal(result, &resp); err != nil {
		return "", 0, fmt.Errorf("parse script source: %w", err)
	}
	currentLine := frame.Location.LineNumber
	if contextLines <= 0 || resp.ScriptSource == "" {
		return resp.ScriptSource, currentLine, nil
	}
	lines := strings.Split(resp.ScriptSource, "\n")
	start := currentLine - contextLines
	end := currentLine + contextLines + 1
	if start < 0 {
		start = 0
	}
	if end > len(lines) {
		end = len(lines)
	}
	return strings.Join(lines[start:end], "\n"), currentLine, nil
}
