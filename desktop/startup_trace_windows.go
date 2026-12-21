package main

import (
	"encoding/json"
	"os"
	"sync"
	"time"

	"golang.org/x/sys/windows"
)

// Включается только сборщиком диагностики через -X. Часы Go не зависят от перевода системных часов.
var startupDiagnostics = "off"
var goStart = time.Now()
var startupBatch struct {
	sync.Mutex
	rows [][5]any
}

// Номера принадлежат потоку окон.
type sceneTrace struct{ attempt int }

func (s sceneTrace) mark(name string, data any) {
	if startupDiagnostics != "on" {
		return
	}
	recordStartup(time.Now(), s, name, data, true)
}

// Мелкие события объединяем. Перед долгим ожиданием сохраняем накопленные границы сразу.
func recordStartup(at time.Time, s sceneTrace, name string, data any, flush bool) {
	startupBatch.Lock()
	defer startupBatch.Unlock()
	startupBatch.rows = append(startupBatch.rows, [5]any{at.Sub(goStart).Microseconds(), s.attempt, 0, name, data})
	if flush || len(startupBatch.rows) >= 8 {
		if body, err := json.Marshal(startupBatch.rows); err == nil {
			startupLog.Printf("@2 %s", body)
		}
		startupBatch.rows = nil
	}
}

func beginStartup(mode string, mainAt, openAt, opened, first time.Time) {
	if startupDiagnostics != "on" {
		return
	}
	var created, exit, kernel, user windows.Filetime
	var before any
	if windows.GetProcessTimes(windows.CurrentProcess(), &created, &exit, &kernel, &user) == nil && created.Nanoseconds() > 0 {
		before = (goStart.UnixNano() - created.Nanoseconds()) / 1000
	}
	s := sceneTrace{}
	recordStartup(goStart, s, "run", map[string]any{"pid": os.Getpid(), "mode": mode, "epochUs": goStart.UnixMicro(), "beforeUs": before, "file": true}, false)
	recordStartup(mainAt, s, "main", nil, false)
	recordStartup(openAt, s, "log.open", nil, false)
	recordStartup(opened, s, "log.opened", nil, false)
	recordStartup(first, s, "log.first", nil, true)
}
