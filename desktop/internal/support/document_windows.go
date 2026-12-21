// Package support проверяет только счётчик и разрешённые для публикации имена.
package support

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	purpose    = "day-on-display/support/v1\x00"
	maxObject  = 96 << 10
	maxPayload = 64 << 10
	maxInteger = 1<<53 - 1
	dateFormat = "2006-01-02T15:04:05Z"
)

var invalid = errors.New("недопустимые данные поддержки")

type Payload struct {
	Schema          int      `json:"schema"`
	Revision        int64    `json:"revision"`
	PublishedAt     string   `json:"publishedAt"`
	TotalSupporters int64    `json:"totalSupporters"`
	Nicknames       []string `json:"nicknames"`
}

type envelope struct {
	Payload   []byte `json:"payload"`
	Signature []byte `json:"signature"`
}

var normalized = windows.NewLazySystemDLL("normaliz.dll").NewProc("IsNormalizedString")

func validName(s string) bool {
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > 48 || strings.TrimSpace(s) != s {
		return false
	}
	for _, r := range s {
		if !unicode.IsLetter(r) && !unicode.IsMark(r) && !unicode.IsDigit(r) && r != ' ' && r != '-' && r != '_' {
			return false
		}
	}
	units, err := windows.UTF16FromString(s)
	if err != nil || normalized.Find() != nil {
		return false
	}
	// NormalizationC = 1. Проверяем исходный текст без замены символов.
	ok, _, _ := normalized.Call(1, uintptr(unsafe.Pointer(&units[0])), uintptr(len(units)-1))
	return ok == 1
}

func (p Payload) valid(now time.Time) bool {
	if p.Schema != 1 || p.Revision < 1 || p.Revision > maxInteger || int64(len(p.Nicknames)) > p.TotalSupporters {
		return false
	}
	date, err := time.Parse(dateFormat, p.PublishedAt)
	if err != nil || date.Year() == 0 || date.Format(dateFormat) != p.PublishedAt || date.After(now.Add(5*time.Minute)) {
		return false
	}
	return ValidateDraft(p.TotalSupporters, p.Nicknames) == nil
}

// ValidateDraft допускает незавершённый счётчик. Перед подписью valid
// дополнительно проверяет, что число участников не меньше числа имён.
func ValidateDraft(total int64, names []string) error {
	if total < 0 || total > maxInteger {
		return errors.New("Укажите число от 0 до 9 007 199 254 740 991.")
	}
	if names == nil || len(names) > 500 {
		return errors.New("В списке может быть не более 500 имён.")
	}
	seen := make(map[string]int, len(names))
	for i, name := range names {
		if !validName(name) {
			return fmt.Errorf("Проверьте имя в строке %d. Допустимы буквы, цифры, пробелы, дефис и подчёркивание, до 48 символов.", i+1)
		}
		if first := seen[name]; first != 0 {
			return fmt.Errorf("Имя в строке %d повторяет строку %d.", i+1, first)
		}
		seen[name] = i + 1
	}
	return nil
}

func canonical(b []byte, dst any) bool {
	if json.Unmarshal(b, dst) != nil {
		return false
	}
	exact, err := json.Marshal(dst)
	return err == nil && bytes.Equal(b, exact)
}

// Sign используется только издателем и локальными тестами.
func Sign(p Payload, key ed25519.PrivateKey, now time.Time) ([]byte, error) {
	if len(key) != ed25519.PrivateKeySize || !p.valid(now) {
		return nil, invalid
	}
	raw, err := json.Marshal(p)
	if err != nil || len(raw) > maxPayload {
		return nil, invalid
	}
	return json.Marshal(envelope{raw, ed25519.Sign(key, append([]byte(purpose), raw...))})
}

func Verify(body []byte, key ed25519.PublicKey, now time.Time) (Payload, error) {
	p, _, err := decode(body, key, now)
	return p, err
}

func decode(body []byte, key ed25519.PublicKey, now time.Time) (Payload, []byte, error) {
	var e envelope
	var p Payload
	if len(body) > maxObject || len(key) != ed25519.PublicKeySize || !canonical(body, &e) || len(e.Payload) > maxPayload || len(e.Signature) != ed25519.SignatureSize ||
		!ed25519.Verify(key, append([]byte(purpose), e.Payload...), e.Signature) || !canonical(e.Payload, &p) || !p.valid(now) {
		return Payload{}, nil, invalid
	}
	return p, e.Payload, nil
}
