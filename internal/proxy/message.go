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
