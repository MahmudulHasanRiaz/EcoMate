package provider

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// TokenCipher decrypts/encrypts provider tokens exactly like Node's
// EncryptionService (apps/backend/src/common/utils/encryption.ts):
// AES-256-GCM, 16-byte random IV (NOT the 12-byte GCM standard —
// Node's ivLength is 16, so Go must use cipher.NewGCMWithNonceSize),
// 16-byte auth tag, no AAD, stored as hex(iv):hex(tag):hex(ct).
// The key is APP_ENCRYPTION_KEY (LICENSE_ENCRYPTION_KEY transitional
// alias), 64 hex chars. Pinned by testdata/aes256gcm/token.json.
type TokenCipher struct {
	gcm cipher.AEAD
}

// ParseEncryptionKey mirrors EncryptionService.parseKey: trimmed,
// hex only, exactly 64 hex chars (32 bytes).
func ParseEncryptionKey(raw string) ([]byte, error) {
	hexKey := strings.TrimSpace(raw)
	if hexKey == "" {
		return nil, errors.New("APP_ENCRYPTION_KEY is not set")
	}
	for _, c := range hexKey {
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
		if !isHex {
			return nil, errors.New("APP_ENCRYPTION_KEY must be hexadecimal (openssl rand -hex 32)")
		}
	}
	if len(hexKey) != 64 {
		return nil, fmt.Errorf("APP_ENCRYPTION_KEY must be 64 hex characters (32 bytes for AES-256), got %d", len(hexKey))
	}
	return hex.DecodeString(hexKey)
}

// NewTokenCipher builds the cipher from the raw env value. Fails
// closed on a missing/malformed key — the sender must never run
// with a guessed key.
func NewTokenCipher(rawKey string) (*TokenCipher, error) {
	key, err := ParseEncryptionKey(rawKey)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	// 16-byte nonce to match Node's ivLength; standard NewGCM would
	// reject every stored token.
	gcm, err := cipher.NewGCMWithNonceSize(block, 16)
	if err != nil {
		return nil, err
	}
	return &TokenCipher{gcm: gcm}, nil
}

// Decrypt reverses Node's encrypt: hex(iv16):hex(tag16):hex(ct).
// Go's Open expects ct||tag, so the stored tag is appended.
func (c *TokenCipher) Decrypt(stored string) (string, error) {
	parts := strings.Split(stored, ":")
	if len(parts) != 3 {
		return "", errors.New("invalid ciphertext format")
	}
	iv, err := hex.DecodeString(parts[0])
	if err != nil || len(iv) != 16 {
		return "", errors.New("invalid ciphertext iv")
	}
	tag, err := hex.DecodeString(parts[1])
	if err != nil || len(tag) != 16 {
		return "", errors.New("invalid ciphertext auth tag")
	}
	ct, err := hex.DecodeString(parts[2])
	if err != nil {
		return "", errors.New("invalid ciphertext body")
	}
	plain, err := c.gcm.Open(nil, iv, append(ct, tag...), nil)
	if err != nil {
		return "", fmt.Errorf("decrypt provider token: %w", err)
	}
	return string(plain), nil
}

// Encrypt produces Node's stored format (used for TikTok token
// refresh write-back, so Node can still read what Go wrote during
// canary/rollback).
func (c *TokenCipher) Encrypt(plaintext string) (string, error) {
	iv := make([]byte, 16)
	if _, err := rand.Read(iv); err != nil {
		return "", err
	}
	sealed := c.gcm.Seal(nil, iv, []byte(plaintext), nil)
	ct, tag := sealed[:len(sealed)-16], sealed[len(sealed)-16:]
	return hex.EncodeToString(iv) + ":" + hex.EncodeToString(tag) + ":" + hex.EncodeToString(ct), nil
}
