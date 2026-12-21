package channel

import (
	"crypto/ed25519"
	"errors"
	"net/http"

	"day-on-display/desktop/internal/releasekeys"
)

const (
	releaseBase = "https://github.com/BBBlok/Day-on-Display"
	indexBase   = "https://raw.githubusercontent.com/BBBlok/Day-on-Display/data"
	releaseCEF  = "150.0.25+g326fdac+chromium-150.0.7871.290"
	// ID публичного BBBlok/Day-on-Display. Переходы к файлам других проектов запрещены.
	setupRedirectBase = "https://release-assets.githubusercontent.com/github-production-release-asset/1504764858/"
)

var production = publicSource(releasekeys.Updates())

func publicSource(key ed25519.PublicKey) Verifier {
	return Verifier{
		origin: releaseBase, indices: indexBase, setupRedirect: setupRedirectBase, key: key, cef: releaseCEF,
		devMinimum: 1, stableMinimum: 1,
		transport: &http.Transport{DisableCompression: true},
	}
}

func (v Verifier) minimum(ch string) uint64 {
	if ch == "dev" {
		return v.devMinimum
	}
	return v.stableMinimum
}

func (v Verifier) checkPublic() error {
	if len(v.key) != ed25519.PublicKeySize {
		return errors.New("не подтверждён открытый ключ обновлений")
	}
	if v.laboratory || !v.ready() {
		return errors.New("не подтверждены адреса, версия CEF или начальные ревизии каналов")
	}
	if v.setupRedirect != setupRedirectBase || !validDeliveryBase(v.setupRedirect) {
		return errors.New("не подтверждён маршрут загрузки Setup")
	}
	return nil
}

// Предварительная проверка не выдаёт разрешения на публикацию. До согласования
// маршрутов, ключа и начальных ревизий даже готовый стенд остаётся закрыт.
func PublicReleaseCheck() error {
	return production.checkPublic()
}

func CheckPublicCEF(cef string) error {
	if cef != production.cef {
		return errors.New("версия CEF сборки отличается от доверенной")
	}
	return nil
}
