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
