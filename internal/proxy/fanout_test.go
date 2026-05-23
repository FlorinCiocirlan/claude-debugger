package proxy_test

import (
	"testing"
	"time"

	"github.com/personal/claude-debugger/internal/proxy"
)

func TestFanout_BroadcastsToAllSubscribers(t *testing.T) {
	f := proxy.NewFanout()
	ch1 := f.Subscribe("a")
	ch2 := f.Subscribe("b")

	msg := proxy.Message{Method: "Debugger.paused"}
	f.Publish(msg)

	for _, ch := range []<-chan proxy.Message{ch1, ch2} {
		select {
		case got := <-ch:
			if got.Method != "Debugger.paused" {
				t.Errorf("unexpected method: %s", got.Method)
			}
		case <-time.After(100 * time.Millisecond):
			t.Error("timeout waiting for event")
		}
	}
}

func TestFanout_UnsubscribeStopsDelivery(t *testing.T) {
	f := proxy.NewFanout()
	ch := f.Subscribe("x")
	f.Unsubscribe("x")
	f.Publish(proxy.Message{Method: "Debugger.resumed"})

	select {
	case <-ch:
		t.Error("received event after unsubscribe")
	case <-time.After(50 * time.Millisecond):
		// correct — nothing received
	}
}
