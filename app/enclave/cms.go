package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/asn1"
	"errors"
)

// berNode is one BER TLV. KMS CiphertextForRecipient may use indefinite lengths, which encoding/asn1 rejects.
type berNode struct {
	class, tag  int
	constructed bool
	content     []byte
	children    []berNode
}

func parseBER(b []byte) (berNode, []byte, error) {
	var n berNode
	if len(b) < 2 {
		return n, nil, errors.New("ber: short")
	}
	n.class, n.constructed, n.tag = int(b[0]>>6), b[0]&0x20 != 0, int(b[0]&0x1f)
	i := 1
	if n.tag == 0x1f {
		n.tag = 0
		for ; i < len(b); i++ {
			n.tag = n.tag<<7 | int(b[i]&0x7f)
			if b[i]&0x80 == 0 {
				i++
				break
			}
		}
	}
	if i >= len(b) {
		return n, nil, errors.New("ber: short")
	}
	l := int(b[i])
	i++
	if l == 0x80 {
		if !n.constructed {
			return n, nil, errors.New("ber: indefinite primitive")
		}
		rest := b[i:]
		for {
			if len(rest) >= 2 && rest[0] == 0 && rest[1] == 0 {
				return n, rest[2:], nil
			}
			c, r, err := parseBER(rest)
			if err != nil {
				return n, nil, err
			}
			n.children, rest = append(n.children, c), r
		}
	}
	if l > 0x80 {
		k := l & 0x7f
		if k > 4 || i+k > len(b) {
			return n, nil, errors.New("ber: bad length")
		}
		l = 0
		for _, x := range b[i : i+k] {
			l = l<<8 | int(x)
		}
		i += k
	}
	if l < 0 || i+l > len(b) {
		return n, nil, errors.New("ber: truncated")
	}
	n.content = b[i : i+l]
	if n.constructed {
		rest := n.content
		for len(rest) > 0 {
			c, r, err := parseBER(rest)
			if err != nil {
				return n, nil, err
			}
			n.children, rest = append(n.children, c), r
		}
	}
	return n, b[i+l:], nil
}

// octets returns the bytes of a primitive or constructed (chunked) OCTET STRING.
func (n berNode) octets() []byte {
	if !n.constructed {
		return n.content
	}
	var out []byte
	for _, c := range n.children {
		out = append(out, c.octets()...)
	}
	return out
}

func (n berNode) oid() (asn1.ObjectIdentifier, error) {
	var o asn1.ObjectIdentifier
	_, err := asn1.Unmarshal(append([]byte{0x06, byte(len(n.content))}, n.content...), &o)
	return o, err
}

var (
	oidEnvelopedData = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 7, 3}
	oidRSAESOAEP     = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 7}
	oidAES256CBC     = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 42}
)

// openEnvelopedData decrypts a CMS EnvelopedData with one KeyTransRecipientInfo (RSAES-OAEP-SHA256) and AES-256-CBC content,
// the format KMS uses for CiphertextForRecipient.
func openEnvelopedData(der []byte, priv *rsa.PrivateKey) ([]byte, error) {
	ci, _, err := parseBER(der)
	if err != nil {
		return nil, err
	}
	if len(ci.children) < 2 {
		return nil, errors.New("cms: bad ContentInfo")
	}
	if o, err := ci.children[0].oid(); err != nil || !o.Equal(oidEnvelopedData) {
		return nil, errors.New("cms: not EnvelopedData")
	}
	if len(ci.children[1].children) != 1 {
		return nil, errors.New("cms: bad content")
	}
	ed := ci.children[1].children[0].children
	var ris, eci *berNode
	for i := range ed {
		switch {
		case ed[i].class == 0 && ed[i].tag == 17:
			ris = &ed[i]
		case ed[i].class == 0 && ed[i].tag == 16 && ris != nil && eci == nil:
			eci = &ed[i]
		}
	}
	if ris == nil || eci == nil || len(ris.children) != 1 || len(eci.children) < 3 {
		return nil, errors.New("cms: bad EnvelopedData")
	}
	ktri := ris.children[0].children
	if len(ktri) != 4 {
		return nil, errors.New("cms: expected KeyTransRecipientInfo")
	}
	if o, err := ktri[2].children[0].oid(); err != nil || !o.Equal(oidRSAESOAEP) {
		return nil, errors.New("cms: key encryption is not RSAES-OAEP")
	}
	cek, err := rsa.DecryptOAEP(sha256.New(), nil, priv, ktri[3].octets(), nil)
	if err != nil {
		return nil, errors.New("cms: key decryption failed")
	}
	alg := eci.children[1].children
	if len(alg) != 2 {
		return nil, errors.New("cms: bad content encryption algorithm")
	}
	if o, err := alg[0].oid(); err != nil || !o.Equal(oidAES256CBC) || len(cek) != 32 {
		return nil, errors.New("cms: content encryption is not AES-256-CBC")
	}
	iv, ct := alg[1].octets(), eci.children[2].octets()
	if len(iv) != aes.BlockSize || len(ct) == 0 || len(ct)%aes.BlockSize != 0 {
		return nil, errors.New("cms: bad ciphertext")
	}
	blk, _ := aes.NewCipher(cek)
	pt := make([]byte, len(ct))
	cipher.NewCBCDecrypter(blk, iv).CryptBlocks(pt, ct)
	p := int(pt[len(pt)-1])
	if p == 0 || p > aes.BlockSize || !bytes.Equal(pt[len(pt)-p:], bytes.Repeat([]byte{byte(p)}, p)) {
		return nil, errors.New("cms: bad padding")
	}
	return pt[:len(pt)-p], nil
}
