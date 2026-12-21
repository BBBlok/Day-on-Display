package main

import (
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const journalCapacity = 400

type journalRecord struct {
	Sequence uint64 `json:"sequence"`
	Time     string `json:"time"`
	Level    string `json:"level"`
	Message  string `json:"message"`
}

type controlJournal struct {
	mu      sync.Mutex
	records [journalCapacity]journalRecord
	first   uint64
	last    uint64
}

func (journal *controlJournal) append(line string) {
	line = strings.TrimRight(line, "\r\n")
	level := "INFO"
	for _, known := range []string{"DEBUG", "INFO", "WARN", "ERROR"} {
		if message, ok := strings.CutPrefix(line, "["+known+"] "); ok {
			level, line = known, message
			break
		}
	}
	if len(line) > 4096 {
		end := 4096
		for !utf8.RuneStart(line[end]) {
			end--
		}
		line = line[:end] + "…"
	}
	record := journalRecord{Time: time.Now().Format("15:04:05"), Level: level, Message: strings.Clone(line)}
	journal.mu.Lock()
	defer journal.mu.Unlock()
	journal.last++
	if journal.first == 0 || journal.last-journal.first >= journalCapacity {
		if journal.last >= journalCapacity {
			journal.first = journal.last - journalCapacity + 1
		} else {
			journal.first = 1
		}
	}
	record.Sequence = journal.last
	journal.records[(record.Sequence-1)%journalCapacity] = record
}

func (journal *controlJournal) read(after uint64, limit int) (uint64, []journalRecord) {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	start := max(after+1, journal.first, 1)
	if start > journal.last {
		return journal.first, nil
	}
	count := min(int(journal.last-start+1), limit)
	records := make([]journalRecord, count)
	for i := range records {
		records[i] = journal.records[(start+uint64(i)-1)%journalCapacity]
	}
	return journal.first, records
}

func (journal *controlJournal) clear() uint64 {
	journal.mu.Lock()
	defer journal.mu.Unlock()
	clear(journal.records[:])
	journal.first = journal.last + 1
	return journal.last
}

func (journal *controlJournal) text(through uint64) string {
	_, records := journal.read(0, journalCapacity)
	return formatJournal(records, through)
}

func formatJournal(records []journalRecord, through uint64) string {
	var output strings.Builder
	for _, record := range records {
		if record.Sequence > through {
			break
		}
		fmt.Fprintf(&output, "%s  %s  %s\r\n", record.Time, record.Level, record.Message)
	}
	return output.String()
}

var sessionJournal controlJournal

func (journal *controlJournal) Write(data []byte) (int, error) {
	journal.append(string(data))
	return len(data), nil
}
