package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/asn1"
	"encoding/hex"
	"os"
	"strings"
	"testing"
)

func tlv(tag byte, parts ...[]byte) []byte {
	c := bytes.Join(parts, nil)
	l := len(c)
	switch {
	case l < 0x80:
		return append([]byte{tag, byte(l)}, c...)
	case l < 0x100:
		return append([]byte{tag, 0x81, byte(l)}, c...)
	default:
		return append([]byte{tag, 0x82, byte(l >> 8), byte(l)}, c...)
	}
}

// indefinite-length BER, the way some encoders (and possibly KMS) emit it
func tlvIndef(tag byte, parts ...[]byte) []byte {
	return append(append([]byte{tag, 0x80}, bytes.Join(parts, nil)...), 0, 0)
}

func oidDER(o asn1.ObjectIdentifier) []byte { b, _ := asn1.Marshal(o); return b }

func envelope(t *testing.T, pub *rsa.PublicKey, msg []byte, indef bool) []byte {
	cek, iv := make([]byte, 32), make([]byte, 16)
	rand.Read(cek)
	rand.Read(iv)
	p := 16 - len(msg)%16
	pt := append(append([]byte{}, msg...), bytes.Repeat([]byte{byte(p)}, p)...)
	ct := make([]byte, len(pt))
	blk, _ := aes.NewCipher(cek)
	cipher.NewCBCEncrypter(blk, iv).CryptBlocks(ct, pt)
	ek, err := rsa.EncryptOAEP(sha256.New(), rand.Reader, pub, cek, nil)
	if err != nil {
		t.Fatal(err)
	}
	seq := tlv
	if indef {
		seq = tlvIndef
	}
	ktri := tlv(0x30, []byte{2, 1, 2}, tlv(0x80, []byte{1, 2, 3}), tlv(0x30, oidDER(oidRSAESOAEP)), tlv(0x04, ek))
	content := tlv(0x80, ct)
	if indef { // constructed, chunked encryptedContent
		content = tlvIndef(0xa0, tlv(0x04, ct[:16]), tlv(0x04, ct[16:]))
	}
	eci := seq(0x30, oidDER(asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 1}), tlv(0x30, oidDER(oidAES256CBC), tlv(0x04, iv)), content)
	ed := seq(0x30, []byte{2, 1, 2}, tlv(0x31, ktri), eci)
	return seq(0x30, oidDER(oidEnvelopedData), seq(0xa0, ed))
}

func TestOpenEnvelopedData(t *testing.T) {
	priv, _ := rsa.GenerateKey(rand.Reader, 2048)
	ms := bytes.Repeat([]byte{0x42}, 32)
	for _, indef := range []bool{false, true} {
		got, err := openEnvelopedData(envelope(t, &priv.PublicKey, ms, indef), priv)
		if err != nil || !bytes.Equal(got, ms) {
			t.Fatalf("indef=%v: %v %x", indef, err, got)
		}
	}
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	if _, err := openEnvelopedData(envelope(t, &priv.PublicKey, ms, false), other); err == nil {
		t.Fatal("opened with the wrong key")
	}
}

// Fixed vector (CONTRACT.md, docs/vectors/kms-derive.txt): master secret 01 x32 -> signer address, X25519 enc pubkey.
func TestDeriveVector(t *testing.T) {
	s := newState(false)
	if s.KeysReady {
		t.Fatal("non-dev state must start without keys")
	}
	if err := s.setKeys(bytes.Repeat([]byte{1}, 32)); err != nil {
		t.Fatal(err)
	}
	got := hex.EncodeToString(s.Signer[:]) + "\n" + hex.EncodeToString(s.EncPk[:])
	want, _ := os.ReadFile("../docs/vectors/kms-derive.txt")
	if strings.TrimSpace(string(want)) != got {
		t.Fatalf("derive vector changed:\n%s", got)
	}
	if _, err := handle(newState(false), "submit", M{}); err == nil || !strings.Contains(err.Error(), "kms_init") {
		t.Fatal("submit must be refused before keys are ready")
	}
}
