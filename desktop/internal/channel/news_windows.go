package channel

import (
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/productversion"
)

// Ключ внешнего словаря — точная версия без v. Добавляем только согласованные
// тексты. Английский обязателен и подставляется отдельно для каждой версии.
type changelog map[string]map[string]string

var changes = changelog{}

func (entries changelog) between(from, to productversion.Version) map[string]string {
	var versions []productversion.Version
	languages := make(map[string]bool)
	for name, texts := range entries {
		v, err := productversion.Parse(name)
		if err != nil || strings.TrimSpace(texts["en"]) == "" {
			continue
		}
		// При откате показываем только целевую версию, при повышении — историю обоих каналов.
		if name != to.Version && (productversion.Compare(v, from) <= 0 || productversion.Compare(v, to) >= 0) {
			continue
		}
		versions = append(versions, v)
		for lang := range texts {
			languages[lang] = true
		}
	}
	slices.SortFunc(versions, func(a, b productversion.Version) int { return productversion.Compare(b, a) })
	out := make(map[string]string, len(languages))
	for lang := range languages {
		var parts []string
		for _, v := range versions {
			texts := entries[v.Version]
			text := strings.TrimSpace(texts[lang])
			if text == "" {
				text = strings.TrimSpace(texts["en"])
			}
			parts = append(parts, "v"+v.Version+"\n"+text)
		}
		out[lang] = strings.Join(parts, "\n\n")
	}
	return out
}

// Событие относится только к последней завершённой смене установки.
type News struct {
	Operation string            `json:"operation"`
	From      string            `json:"from"`
	To        string            `json:"to"`
	Channel   string            `json:"channel"`
	Notes     map[string]string `json:"notes"`
	Unread    bool              `json:"unread"`
	Downgrade bool              `json:"downgrade"`
	data      string
}

func InstalledNews(r install.Record, data string) *News {
	return (updater{source: production}).news(r, data, changes)
}
func (u updater) news(r install.Record, data string, entries changelog) *News {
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
	notes := entries.between(from, to)
	if len(notes) == 0 {
		return nil
	}
	var read string
	unread := readState(filepath.Join(data, "release-read.json"), &read) != nil || read != result.Operation
	return &News{Operation: result.Operation, From: result.From, To: release.Version, Channel: r.Channel, Notes: notes, Unread: unread, Downgrade: productversion.Compare(to, from) < 0, data: data}
}
func (n News) MarkRead() error {
	return writeState(n.data, "release-read.json", n.Operation)
}
