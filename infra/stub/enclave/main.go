// Stub enclave: CONTRACT wire (4-byte BE length + JSON) on TCP 127.0.0.1:5005.
// "attestation" returns a REAL NSM attestation document from /dev/nsm.
package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/hf/nsm"
	"github.com/hf/nsm/request"
	"golang.org/x/crypto/sha3"
)

var signerPub []byte
var signerAddr string
var encPub []byte

type req struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params struct {
		Nonce string `json:"nonce"`
	} `json:"params"`
}

func attest(nonce []byte) (map[string]any, error) {
	s, err := nsm.OpenDefaultSession()
	if err != nil {
		return nil, fmt.Errorf("nsm open: %w", err)
	}
	defer s.Close()
	r, err := s.Send(&request.Attestation{Nonce: nonce, PublicKey: signerPub, UserData: encPub})
	if err != nil || r.Attestation == nil || r.Attestation.Document == nil {
		return nil, fmt.Errorf("nsm attestation failed: %v", err)
	}
	pcr0 := ""
	if p, err := s.Send(&request.DescribePCR{Index: 0}); err == nil && p.DescribePCR != nil {
		pcr0 = hex.EncodeToString(p.DescribePCR.Data)
	}
	return map[string]any{
		"doc_b64": base64.StdEncoding.EncodeToString(r.Attestation.Document), "signer_address": signerAddr,
		"enc_pubkey_hex": hex.EncodeToString(encPub), "pcr0_hex": pcr0, "mock": false,
	}, nil
}

func handle(b []byte) map[string]any {
	var q req
	if err := json.Unmarshal(b, &q); err != nil {
		return map[string]any{"id": nil, "error": err.Error()}
	}
	switch q.Method {
	case "health":
		return map[string]any{"id": q.ID, "result": map[string]any{"ok": true}}
	case "attestation":
		n, _ := hex.DecodeString(q.Params.Nonce)
		res, err := attest(n)
		if err != nil {
			return map[string]any{"id": q.ID, "error": err.Error()}
		}
		return map[string]any{"id": q.ID, "result": res}
	}
	return map[string]any{"id": q.ID, "error": "unknown method " + q.Method}
}

func serve(c net.Conn) {
	defer c.Close()
	for {
		var h [4]byte
		if _, err := io.ReadFull(c, h[:]); err != nil {
			return
		}
		n := binary.BigEndian.Uint32(h[:])
		if n > 1<<20 {
			return
		}
		buf := make([]byte, n)
		if _, err := io.ReadFull(c, buf); err != nil {
			return
		}
		out, _ := json.Marshal(handle(buf))
		binary.BigEndian.PutUint32(h[:], uint32(len(out)))
		if _, err := c.Write(append(h[:], out...)); err != nil {
			return
		}
	}
}

func main() {
	sk, _ := secp256k1.GeneratePrivateKey()
	signerPub = sk.PubKey().SerializeUncompressed()
	k := sha3.NewLegacyKeccak256()
	k.Write(signerPub[1:])
	signerAddr = "0x" + hex.EncodeToString(k.Sum(nil)[12:])
	e, _ := ecdh.X25519().GenerateKey(rand.Reader)
	encPub = e.PublicKey().Bytes()

	l, err := net.Listen("tcp", "127.0.0.1:5005")
	if err != nil {
		panic(err)
	}
	for {
		c, err := l.Accept()
		if err != nil {
			continue
		}
		go serve(c)
	}
}
