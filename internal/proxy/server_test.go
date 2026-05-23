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
