// Package releasekeys проверяет открытые ключи, подтверждённые владельцем при сборке.
package releasekeys

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
)

// Владелец проверил обе пары из офлайн-копии. SHA-256 считается по 32 байтам ключа.
const (
	supportKey    = "kDzQH614MGB36HegcK2N9QRgjCXhBkIAREi8aK/LvW4="
	supportSHA256 = "79580631825074ca363f97e1ed8a5a3e870921e3b9964fba49b45226b6b6ef58"
	updateKey     = "V1/KH4Hkj1F3Slif5WMNzOY9Gl6jSmJWJsXx3fBAOjE="
	updateSHA256  = "bf671af45d85602a85bd2b2122951675c229578ec5c9ec0d46cbb94f2f0e0120"
)

func pinned(encoded, fingerprint, other string) ed25519.PublicKey {
	b, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(b) != ed25519.PublicKeySize || base64.StdEncoding.EncodeToString(b) != encoded || encoded == other || bytes.Equal(b, make([]byte, ed25519.PublicKeySize)) {
		return nil
	}
	h := sha256.Sum256(b)
	if hex.EncodeToString(h[:]) != fingerprint {
		return nil
	}
	return b
}

func Support() ed25519.PublicKey { return pinned(supportKey, supportSHA256, updateKey) }
func Updates() ed25519.PublicKey { return pinned(updateKey, updateSHA256, supportKey) }
