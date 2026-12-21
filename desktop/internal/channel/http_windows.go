package channel

import (
	"context"
	"crypto/ed25519"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// В конфигурации закреплены и сервер, и каталог выдачи. Пустое значение
// запрещает переходы даже при наличии корректной подписи индекса.
var githubDirectory = regexp.MustCompile(`^https://release-assets\.githubusercontent\.com/github-production-release-asset/[1-9][0-9]*/$`)
var githubAsset = regexp.MustCompile(`^[A-Za-z0-9-]+$`)

func validDeliveryBase(base string) bool { return githubDirectory.MatchString(base) }

func deliveryURL(base, location string) bool {
	if !validDeliveryBase(base) || !strings.HasPrefix(location, base) || strings.Contains(location, "#") {
		return false
	}
	_, err := url.Parse(location)
	name, _, _ := strings.Cut(location[len(base):], "?")
	return err == nil && githubAsset.MatchString(name)
}

// Клиент не использует cookie, авторизацию или автоматические перенаправления.
func (v Verifier) get(ctx context.Context, address, redirect string, limit int64, read func(io.Reader) error) error {
	if !v.ready() {
		return errors.New("не задан доверенный источник")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	get := func(address string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
		if err != nil {
			return nil, errors.New("недопустимый адрес загрузки")
		}
		req.Header.Set("User-Agent", "")
		req.Header.Set("Accept-Encoding", "identity")
		// Один запрос без переноса заголовков. Ошибка транспорта может содержать временный URL.
		res, err := v.transport.RoundTrip(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, errors.New("источник обновлений недоступен")
		}
		return res, nil
	}
	res, err := get(address)
	if err != nil {
		return err
	}
	if res.StatusCode == http.StatusFound && redirect != "" {
		res.Body.Close()
		locations := res.Header.Values("Location")
		if len(locations) != 1 || !deliveryURL(redirect, locations[0]) {
			return errors.New("переход загрузки запрещён")
		}
		res, err = get(locations[0])
		if err != nil {
			return err
		}
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength > limit || res.Header.Get("Content-Encoding") != "" {
		return errors.New("недопустимый ответ источника обновлений")
	}
	return read(io.LimitReader(res.Body, limit+1))
}

func (v Verifier) Fetch(ctx context.Context, channel string, previous Cursor) (Verified, error) {
	if !validChannel(channel) {
		return Verified{}, errors.New("неизвестный канал")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var pair [2][]byte
	for n, ext := range []string{".json", ".sig"} {
		limit := int64(MaxIndex)
		if n == 1 {
			limit = ed25519.SignatureSize
		}
		err := v.get(ctx, v.indices+"/channels/"+channel+ext, "", limit, func(r io.Reader) error {
			b, err := io.ReadAll(r)
			if err != nil {
				return err
			}
			if int64(len(b)) > limit {
				return errors.New("превышен размер ответа")
			}
			pair[n] = b
			return nil
		})
		if err != nil {
			return Verified{}, err
		}
	}
	return v.Verify(channel, previous, pair[0], pair[1])
}

// Download записывает только во временный приёмник. После любой ошибки
// вызывающий обязан отбросить частичный результат.
func (s Selection) Download(ctx context.Context, temporary io.Writer) error {
	t := s.target
	return s.source.get(ctx, t.URL, s.source.setupRedirect, t.SetupBytes, func(r io.Reader) error {
		return verifyFile(r, temporary, t.SetupBytes, t.SetupSHA256)
	})
}
