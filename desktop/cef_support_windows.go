package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sync/atomic"

	"day-on-display/desktop/internal/support"
)

// Для каждого показа своя очередь из одного снимка. Ответ закрытой вкладки
// не может заменить новый даже при перезагрузке страницы с тем же номером.
type supportView struct {
	show    uint64
	cancel  context.CancelFunc
	pending *atomic.Pointer[string]
}

func (v *supportView) close() {
	if v.cancel != nil {
		v.cancel()
		v.cancel = nil
	}
	v.pending = nil
}

func (v *supportView) visibility(ctx context.Context, client *support.Client, args string) {
	var visible bool
	var show uint64
	if _, err := fmt.Sscan(args, &visible, &show); err != nil || show < v.show {
		return
	}
	if !visible {
		if show == v.show {
			v.close()
		}
		return
	}
	if show == v.show {
		return
	}
	v.close()
	v.show = show
	pending := new(atomic.Pointer[string])
	v.pending = pending
	emit := func(snapshot *support.Snapshot) {
		body, err := json.Marshal(map[string]any{"type": "dod-host-support", "show": show, "support": snapshot, "enabled": client != nil})
		if err == nil {
			cmd := "deliver " + string(body)
			pending.Store(&cmd)
		}
	}
	if client == nil {
		emit(nil)
		return
	}
	watch, cancel := context.WithCancel(ctx)
	v.cancel = cancel
	go client.Watch(watch, emit)
}

func (v *supportView) deliver(send func(string) bool) {
	if v.pending == nil {
		return
	}
	if cmd := v.pending.Load(); cmd != nil && send(*cmd) {
		v.pending.CompareAndSwap(cmd, nil)
	}
}
