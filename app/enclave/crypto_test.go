package main

import (
	"encoding/hex"
	"os"
	"strings"
	"testing"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"math/big"
)

func fill(b byte, n int) []byte {
	o := make([]byte, n)
	for i := range o {
		o[i] = b
	}
	return o
}
func arr32(b []byte) (o [32]byte) { copy(o[:], b); return }

func TestBatchDigestVector(t *testing.T) {
	var vault, u Addr
	copy(vault[:], fill(0x22, 20))
	copy(u[:], fill(0x11, 20))
	var aa, bb, cc B32
	aa[31], bb[31], cc[31] = 0xaa, 0xbb, 0xcc
	d := batchDigest(31337, vault, 3, aa, bb, cc, 4, []Wd{{u, 5000000}})
	if hex.EncodeToString(d[:]) != "a62283d695ef7b309f3c5695d68bebefe9f260ee057e952ada98c85450475156" {
		t.Fatalf("digest %x", d)
	}
}

func TestEciesVector(t *testing.T) {
	rsk := arr32(fill(7, 32))
	rpk := x25519Pub(rsk)
	if hex.EncodeToString(rpk[:]) != "13be4feaeaf204c7fd3358fc9c00721881d174278128227ec674f37f7fe97b6d" {
		t.Fatalf("pk %x", rpk)
	}
	var n [12]byte
	copy(n[:], fill(3, 12))
	blob := eciesEncryptWith(rpk, arr32(fill(9, 32)), n, []byte("hello dark pool"))
	want, _ := os.ReadFile("../docs/vectors/ecies.blob.txt")
	if hex.EncodeToString(blob) != strings.TrimSpace(string(want)) {
		t.Fatalf("blob %x", blob)
	}
	pt, err := eciesDecrypt(rsk, blob)
	if err != nil || string(pt) != "hello dark pool" {
		t.Fatal("roundtrip")
	}
}

func TestEip712Vector(t *testing.T) {
	sk := secp256k1.PrivKeyFromBytes(fill(1, 32))
	trader := addrFromPub(sk.PubKey())
	if hex.EncodeToString(trader[:]) != "1a642f0e3c3af545e7acbd38b07251b3990914f1" {
		t.Fatalf("trader %x", trader)
	}
	var vault Addr
	copy(vault[:], fill(0x22, 20))
	ds := domainSeparator(31337, vault)
	if hex.EncodeToString(ds[:]) != "823238e6c8df730e1aff25597a8c4d2ec0aaab66537b070e57eaf06503891655" {
		t.Fatalf("domain %x", ds)
	}
	dg := typedDigest(ds, orderStructHash(trader, 0, big.NewInt(60000000000), big.NewInt(100000000), 0, big.NewInt(1)))
	want, _ := os.ReadFile("../docs/vectors/eip712.digest.txt")
	if hex.EncodeToString(dg[:]) != strings.TrimSpace(string(want)) {
		t.Fatalf("digest %x", dg)
	}
	sig := sign(sk, dg)
	if hex.EncodeToString(sig) != "87cf80f9c635a865c020326dcf74e9e9b3e5bc1960f4a7fd348efa783fefdd3b680af9a2de7e0dc90c00199896c36627f3d0a758570ce507dc2074dcfc3497bb1b" {
		t.Fatalf("sig %x", sig)
	}
	if a, ok := recoverAddr(dg, sig); !ok || a != trader {
		t.Fatal("recover")
	}
}
