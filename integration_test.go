//go:build integration

package chrome_debugger_test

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
			if err != nil {
				return
			}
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
					ID:     msg.ID,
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
					ID:     msg.ID,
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
