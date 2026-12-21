package support

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"day-on-display/desktop/internal/releasekeys"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

type Snapshot struct {
	TotalSupporters int64    `json:"totalSupporters"`
	Nicknames       []string `json:"nicknames"`
}

type Client struct {
	mu            sync.Mutex
	dir, endpoint string
	key           ed25519.PublicKey
	minimum       int64
	http          *http.Client
	now           func() time.Time
	wait          func(context.Context, time.Duration) bool
}

const endpointURL = "https://raw.githubusercontent.com/BBBlok/Day-on-Display/data/v1/support.json"
const minimumRevision = 1

func New(dir string) *Client {
	return publicClient(dir, releasekeys.Support(), minimumRevision)
}

func publicClient(dir string, key ed25519.PublicKey, minimum int64) *Client {
	if len(key) != ed25519.PublicKeySize || minimum < 1 || minimum > maxInteger {
		return nil
	}
	return newClient(dir, endpointURL, key, minimum, nil)
}

func NewLab(dir, endpoint string, key ed25519.PublicKey, roots *x509.CertPool) (*Client, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || !net.ParseIP(u.Hostname()).IsLoopback() || u.User != nil || u.Fragment != "" || len(key) != ed25519.PublicKeySize || roots == nil {
		return nil, invalid
	}
	return newClient(dir, endpoint, key, 1, roots.Clone()), nil
}

func newClient(dir, endpoint string, key ed25519.PublicKey, minimum int64, roots *x509.CertPool) *Client {
	transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, DisableCompression: true, DisableKeepAlives: true}
	h := &http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &Client{dir: dir, endpoint: endpoint, minimum: minimum, key: append(ed25519.PublicKey(nil), key...), http: h, now: time.Now, wait: wait}
}

func validETag(tag string) bool {
	if len(tag) > 256 {
		return false
	}
	s := strings.TrimPrefix(tag, "W/")
	if len(s) < 2 || s[0] != '"' || s[len(s)-1] != '"' {
		return false
	}
	for _, c := range s[1 : len(s)-1] {
		if c < 0x21 || c > 0x7e || c == '"' {
			return false
		}
	}
	return true
}

func (c *Client) fetch(ctx context.Context, r *record) (*Snapshot, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept-Encoding", "identity")
	req.Header.Set("User-Agent", "")
	cached := r.snapshot(c.key, c.now())
	if cached != nil && r.Revision >= c.minimum && validETag(r.ETag) {
		req.Header.Set("If-None-Match", r.ETag)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode == 304 && req.Header.Get("If-None-Match") != "" {
		return cached, nil
	}
	if res.StatusCode != 200 || res.ContentLength > maxObject || res.Header.Get("Content-Encoding") != "" {
		return nil, invalid
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, maxObject+1))
	if err != nil {
		return nil, err
	}
	p, h, err := r.accept(b, c.key, c.now())
	if err != nil || p.Revision < c.minimum {
		return nil, invalid
	}
	r.Body, r.Hash, r.Revision, r.PublishedAt = b, h, p.Revision, p.PublishedAt
	r.ETag = ""
	if tag := res.Header.Get("ETag"); validETag(tag) && len(res.Header.Values("ETag")) == 1 {
		r.ETag = tag
	}
	return &Snapshot{p.TotalSupporters, p.Nicknames}, nil
}

func wait(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func (r record) delay(now time.Time, hasCopy bool) time.Duration {
	if r.Attempt.IsZero() {
		return 0
	}
	interval := []time.Duration{15 * time.Minute, 15 * time.Minute, time.Hour, 6 * time.Hour, 24 * time.Hour}[r.Failures]
	if hasCopy && !r.Success.Before(r.Attempt) {
		return 24*time.Hour - now.Sub(r.Success)
	}
	return interval - now.Sub(r.Attempt)
}

// Watch вызывается в фоновой горутине на время одного показа.
// Отмена прошлого показа завершает запрос до передачи блокировки следующему.
func (c *Client) Watch(ctx context.Context, emit func(*Snapshot)) {
	if c == nil || c.http == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	root, lock, err := openCache(c.dir)
	if err != nil {
		emit(nil)
		return
	}
	defer root.Close()
	defer lock.Close()
	r, err := readCache(root)
	if err != nil {
		emit(nil)
		return
	}
	now := c.now().UTC()
	snapshot := r.snapshot(c.key, now)
	if ctx.Err() != nil {
		return
	}
	emit(snapshot)
	// При переводе часов назад ограничиваем паузу, сохраняя защиту от частых открытий.
	if r.Attempt.After(now) || r.Success.After(now) {
		r.Attempt, r.Success = now, time.Time{}
		if r.save(root) != nil {
			return
		}
	}
	for ctx.Err() == nil {
		if d := r.delay(c.now().UTC(), snapshot != nil); d > 0 {
			if !c.wait(ctx, d) {
				return
			}
		}
		if ctx.Err() != nil {
			return
		}
		r.Attempt = c.now().UTC()
		if r.save(root) != nil {
			return
		}
		before := r.Revision
		next, err := c.fetch(ctx, &r)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			r.Failures = min(4, r.Failures+1)
		} else {
			r.Failures = 0
			r.Success = c.now().UTC()
		}
		if r.save(root) != nil || ctx.Err() != nil {
			return
		}
		if err == nil {
			if r.Revision != before && writeLocal(root, floorName, r.boundary()) != nil {
				return
			}
			snapshot = next
			emit(snapshot)
		}
	}
}
