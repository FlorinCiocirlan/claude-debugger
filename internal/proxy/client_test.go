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
