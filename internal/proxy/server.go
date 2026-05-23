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

	// Protects concurrent writes to ijConn
	writeMu sync.Mutex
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
