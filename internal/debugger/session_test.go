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
	sess, err := debugger.NewSession(wsURL, 0) // proxy port 0 disables IntelliJ proxy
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
	sess, err := debugger.NewSession(wsURL, 0)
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
