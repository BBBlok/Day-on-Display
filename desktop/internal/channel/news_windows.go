package channel

import (
	"encoding/hex"
	"os"
	"path/filepath"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/productversion"
)

// Событие относится только к последней завершённой смене установки.
// Текст берём из подписанного выпуска на диске, даже если в сети уже есть следующий.
type News struct {
	Operation string `json:"operation"`
	From      string `json:"from"`
	To        string `json:"to"`
	Channel   string `json:"channel"`
	Notes     Notes  `json:"notes"`
	Unread    bool   `json:"unread"`
	Downgrade bool   `json:"downgrade"`
	data      string
}

func InstalledNews(r install.Record, data string) *News {
	return (updater{source: production}).news(r, data)
}
func (u updater) news(r install.Record, data string) *News {
	if r.OriginalHash == "" {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(r.Root, switchFile)); !os.IsNotExist(err) {
		return nil
	}
	var result struct {
		Operation, From, To string
		Confirmed           bool
	}
	if readState(filepath.Join(r.Root, "last-update.json"), &result) != nil || !result.Confirmed || result.To != r.Version || result.From == result.To || len(result.Operation) != 32 {
		return nil
	}
	if _, err := hex.DecodeString(result.Operation); err != nil {
		return nil
	}
	from, e := productversion.Parse(result.From)
	if e != nil {
		return nil
	}
	to, e := productversion.Parse(result.To)
	if e != nil {
		return nil
	}
	release, e := u.installedRelease(r)
	if e != nil {
		return nil
	}
	var read string
	unread := readState(filepath.Join(data, "release-read.json"), &read) != nil || read != result.Operation
	return &News{Operation: result.Operation, From: result.From, To: release.Version, Channel: r.Channel, Notes: release.Notes, Unread: unread, Downgrade: productversion.Compare(to, from) < 0, data: data}
}
func (n News) MarkRead() error {
	return writeState(n.data, "release-read.json", n.Operation)
}
