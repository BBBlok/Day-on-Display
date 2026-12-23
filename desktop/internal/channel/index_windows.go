// Package channel проверяет подписанный индекс до выбора и загрузки комплекта.
package channel

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/productversion"
)

const (
	IndexSchema = 2
	MaxEnvelope = 96 << 10
	MaxIndex    = 64 << 10
	MaxSetup    = 2 << 30
	Product     = "day-on-display"
)

type Index struct {
	Schema   int      `json:"schema"`
	Product  string   `json:"product"`
	Channel  string   `json:"channel"`
	Revision uint64   `json:"revision"`
	Release  *Release `json:"release"`
}

type Release struct {
	// Пока оба канала не готовы, издатель оставляет поле пустым для старых читателей.
	PreservesExtensions bool   `json:"preservesExtensions,omitempty"`
	Version             string `json:"version"`
	InstallSchema       int    `json:"installSchema"`
	DataSchema          int    `json:"dataSchema"`
	CEF                 string `json:"cef"`
	install.Protocol
	Targets [3]Target `json:"targets"`
}

type envelope struct {
	Payload   []byte `json:"payload"`
	Signature []byte `json:"signature"`
}

type Target struct {
	Architecture    string `json:"architecture"`
	URL             string `json:"url"`
	SetupBytes      int64  `json:"setupBytes"`
	SetupSHA256     string `json:"setupSha256"`
	PayloadSHA256   string `json:"payloadSha256"`
	PayloadBytes    int64  `json:"payloadBytes"`
	UninstallBytes  int64  `json:"uninstallBytes"`
	UninstallSHA256 string `json:"uninstallSha256"`
	LauncherBytes   int64  `json:"launcherBytes"`
	LauncherSHA256  string `json:"launcherSha256"`
}

// Доверие задаёт сборка, не ответ сервера. До выпуска ключа нулевое значение
// запрещает проверку и сетевые запросы. Стенд создаёт экземпляр только в тестах.
type Verifier struct {
	laboratory                bool
	transport                 http.RoundTripper
	key                       ed25519.PublicKey
	origin                    string
	indices                   string
	setupRedirect             string
	devMinimum, stableMinimum uint64
	cef                       string
}

type Cursor struct {
	Channel  string
	Revision uint64
	Digest   [32]byte
}

type Verified struct {
	source          Verifier
	index           Index
	cursor          Cursor
	body, signature []byte
}

// SignedPair возвращает независимые копии для повторной проверки после перезапуска.
func (v Verified) SignedPair() ([]byte, []byte) {
	return bytes.Clone(v.body), bytes.Clone(v.signature)
}

func (v Verified) Cursor() Cursor { return v.cursor }
func (v Verified) Release() (Release, bool) {
	if v.index.Release == nil {
		return Release{}, false
	}
	return *v.index.Release, true
}

func (v Verifier) ready() bool {
	return v.canVerify() && v.transport != nil && v.devMinimum > 0 && v.stableMinimum > 0 &&
		((v.laboratory && v.indices == v.origin) || (!v.laboratory && v.indices == indexBase && v.origin == releaseBase && v.cef == releaseCEF))
}

func (v Verifier) canVerify() bool {
	u, err := url.Parse(v.origin)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && u.String() == v.origin && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && len(v.key) == ed25519.PublicKeySize && strings.TrimSpace(v.cef) != ""
}
func validChannel(s string) bool { return s == "dev" || s == "stable" }
func validHash(s string) bool {
	b, err := hex.DecodeString(s)
	return err == nil && len(b) == sha256.Size && s == strings.ToLower(s) && s != strings.Repeat("0", 64)
}
func setupURL(origin, version, arch string) string {
	return origin + "/releases/download/v" + version + "/Day-on-Display-Setup-" + arch + ".exe"
}

// VerifyEnvelope принимает единый файл. Подписан только payload. В кеше
// сохраняем декодированные байты и подпись, чтобы не дублировать Base64.
func (v Verifier) VerifyEnvelope(channel string, previous Cursor, raw []byte) (Verified, error) {
	var e envelope
	if len(raw) > MaxEnvelope || json.Unmarshal(raw, &e) != nil || len(e.Payload) > MaxIndex || len(e.Signature) != ed25519.SignatureSize {
		return Verified{}, ErrSignature
	}
	canonical, err := json.Marshal(e)
	if err != nil || !bytes.Equal(raw, canonical) {
		return Verified{}, ErrSignature
	}
	return v.Verify(channel, previous, e.Payload, e.Signature)
}

// Verify принимает только один формат сериализации. Обратное кодирование
// исключает дубликаты, лишние поля, алиасы регистра и усечённые массивы.
func (v Verifier) Verify(channel string, previous Cursor, body, sig []byte) (Verified, error) {
	if !v.ready() {
		return Verified{}, errors.New("не задан источник обновлений")
	}
	signed, err := v.verifyPair(channel, previous, body, sig)
	if err == nil && signed.cursor.Revision < v.minimum(channel) {
		return Verified{}, errors.New("ревизия ниже минимума сборки")
	}
	return signed, err
}

// Завершённая установка и прерванная операция проверяются по их точному курсору.
// Новые загрузки дополнительно ограничены нижней границей сборки в Verify.
func (v Verifier) verifyPair(channel string, previous Cursor, body, sig []byte) (Verified, error) {
	if !v.canVerify() || !validChannel(channel) || len(body) > MaxIndex || len(sig) != ed25519.SignatureSize || !ed25519.Verify(v.key, body, sig) {
		return Verified{}, ErrSignature
	}
	var i Index
	if err := json.Unmarshal(body, &i); err != nil {
		return Verified{}, err
	}
	canonical, err := json.Marshal(i)
	if err != nil || !bytes.Equal(body, canonical) || i.Schema != IndexSchema || i.Product != Product || i.Channel != channel || i.Revision == 0 {
		return Verified{}, errors.New("неверный формат, продукт или канал индекса")
	}
	current := Cursor{channel, i.Revision, sha256.Sum256(body)}
	if previous != (Cursor{}) && (previous.Channel != channel || previous.Revision == 0 || previous.Digest == [32]byte{} || current.Revision < previous.Revision || current.Revision == previous.Revision && current != previous) {
		return Verified{}, errors.New("устаревшая или противоречивая ревизия индекса")
	}
	if i.Release != nil {
		if err := v.validate(channel, *i.Release); err != nil {
			return Verified{}, err
		}
	}
	return Verified{source: v, index: i, cursor: current, body: bytes.Clone(body), signature: bytes.Clone(sig)}, nil
}

var ErrSignature = errors.New("не подтверждена подпись индекса")
var ErrIncompatible = errors.New("несовместимая версия, установка или профиль")

func (v Verifier) parseVersion(raw string) (productversion.Version, error) {
	if v.laboratory {
		return productversion.Parse(raw)
	}
	return productversion.ParseRelease(raw)
}

func (v Verifier) validate(channel string, r Release) error {
	version, err := v.parseVersion(r.Version)
	if err != nil || version.Channel != channel || r.PreservesExtensions && r.Version == "0.0.1-dev.1" || r.DataSchema != 1 || r.InstallSchema != 1 || !r.Protocol.Supported() || r.CEF != v.cef {
		return ErrIncompatible
	}
	for n, arch := range []string{"x64", "x86", "arm64"} {
		t := r.Targets[n]
		if t.PayloadBytes <= 0 || t.PayloadBytes > 8<<30 {
			return fmt.Errorf("неверный размер распаковки %s", arch)
		}
		if t.Architecture != arch || t.URL != setupURL(v.origin, r.Version, arch) || t.SetupBytes <= 0 || t.SetupBytes > MaxSetup || t.UninstallBytes != t.LauncherBytes || t.UninstallSHA256 != t.LauncherSHA256 || t.LauncherBytes <= 0 || t.LauncherBytes > 64<<20 || !validHash(t.SetupSHA256) || !validHash(t.PayloadSHA256) || !validHash(t.LauncherSHA256) {
			return fmt.Errorf("неверная цель %s", arch)
		}
		for _, other := range r.Targets[:n] {
			if t.SetupSHA256 == other.SetupSHA256 || t.PayloadSHA256 == other.PayloadSHA256 || t.LauncherSHA256 == other.LauncherSHA256 {
				return errors.New("совпадают комплекты разных архитектур")
			}
		}
	}
	return nil
}
