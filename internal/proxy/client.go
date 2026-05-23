package proxy

import (
	"encoding/json"
	"sync"

	"github.com/gorilla/websocket"
)

func IntPtr(i int) *int { return &i }

type Client struct {
	conn              *websocket.Conn
	fanout            *Fanout
	remapper          *Remapper
	writeMu           sync.Mutex
	unresolvedHandler func(remappedID int, msg Message)
	handlerMu         sync.RWMutex
}

// SetUnresolvedHandler registers a callback invoked when a Chrome response
// has an ID that is not found in the remapper (i.e., belongs to IntelliJ).
func (c *Client) SetUnresolvedHandler(fn func(remappedID int, msg Message)) {
	c.handlerMu.Lock()
	c.unresolvedHandler = fn
	c.handlerMu.Unlock()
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
		if msg.IsResponse() {
			_, origID, replyCh, ok := c.remapper.Resolve(*msg.ID)
			if ok {
				msg.ID = IntPtr(origID)
				replyCh <- msg
			} else {
				// Not registered in remapper — may belong to IntelliJ.
				c.handlerMu.RLock()
				fn := c.unresolvedHandler
				c.handlerMu.RUnlock()
				if fn != nil {
					fn(*msg.ID, msg)
				}
			}
		}
	}
}
