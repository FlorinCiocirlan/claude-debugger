package proxy

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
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

	// Protects concurrent writes to ijConn
	writeMu sync.Mutex

	// HTTP discovery forwarding (set via SetHTTPProxy). When chromeHTTPBase is
	// empty, ServeHTTP falls back to WebSocket-only behavior.
	chromeHTTPBase string // e.g. "http://localhost:9222"
	chromeHostPort string // e.g. "localhost:9222" — rewritten to proxyHostPort in JSON bodies
	proxyHostPort  string // e.g. "localhost:9223"
}

func NewServer(client *Client, remapper *Remapper, fanout *Fanout) *Server {
	s := &Server{
		client:    client,
		remapper:  remapper,
		fanout:    fanout,
		ijPending: make(map[int]int),
	}
	// Register callback so client.readLoop routes unresolved responses here.
	client.SetUnresolvedHandler(func(remappedID int, msg Message) {
		s.RouteResponse(remappedID, msg)
	})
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
		// Clear pending entries for this session
		s.ijPendingMu.Lock()
		s.ijPending = make(map[int]int)
		s.ijPendingMu.Unlock()
	}()

	// Read IntelliJ messages and forward to Chrome with ID remapping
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
}

// RouteResponse checks if a Chrome response belongs to IntelliJ (by remapped ID)
// and if so, routes it back. Returns true if handled.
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
	s.writeMu.Lock()
	conn.WriteMessage(websocket.TextMessage, data)
	s.writeMu.Unlock()
}

func (s *Server) forwardEvents(ch <-chan Message) {
	for msg := range ch {
		s.sendToIntelliJ(msg)
	}
}

// SetHTTPProxy enables HTTP discovery forwarding. IntelliJ's "Attach to
// Node.js/Chrome" hits /json/version and /json/list before opening the
// WebSocket; without these endpoints it returns "Invalid response from the
// remote host". chromeHTTPBase is the Chrome DevTools HTTP root (e.g.
// "http://localhost:9222"). chromeHostPort/proxyHostPort are used to rewrite
// webSocketDebuggerUrl fields so IntelliJ targets the proxy port.
func (s *Server) SetHTTPProxy(chromeHTTPBase, chromeHostPort, proxyHostPort string) {
	s.chromeHTTPBase = chromeHTTPBase
	s.chromeHostPort = chromeHostPort
	s.proxyHostPort = proxyHostPort
}

// ServeHTTP routes WebSocket upgrades to HandleWS and other requests to the
// HTTP discovery forwarder (when configured via SetHTTPProxy).
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		s.HandleWS(w, r)
		return
	}
	if s.chromeHTTPBase == "" {
		http.Error(w, "HTTP discovery not enabled", http.StatusBadRequest)
		return
	}
	s.handleHTTPDiscovery(w, r)
}

func (s *Server) handleHTTPDiscovery(w http.ResponseWriter, r *http.Request) {
	upstream := s.chromeHTTPBase + r.URL.RequestURI()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, upstream, r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	for k, vv := range r.Header {
		if isHopByHop(k) {
			continue
		}
		for _, v := range vv {
			req.Header.Add(k, v)
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		http.Error(w, "upstream Chrome unreachable: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	if s.chromeHostPort != "" && s.proxyHostPort != "" {
		body = bytes.ReplaceAll(body, []byte(s.chromeHostPort), []byte(s.proxyHostPort))
	}
	for k, vv := range resp.Header {
		if isHopByHop(k) || strings.EqualFold(k, "Content-Length") {
			continue
		}
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

func isHopByHop(h string) bool {
	switch strings.ToLower(h) {
	case "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
		"te", "trailer", "transfer-encoding", "upgrade":
		return true
	}
	return false
}
