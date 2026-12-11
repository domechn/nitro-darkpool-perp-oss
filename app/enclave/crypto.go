package main

import (
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"math/big"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"golang.org/x/crypto/chacha20poly1305"
	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/hkdf"
	"golang.org/x/crypto/sha3"
)

var eciesInfo = []byte("darkpool-ecies-v1")

type Addr [20]byte
type B32 [32]byte

func keccak(parts ...[]byte) B32 {
	h := sha3.NewLegacyKeccak256()
	for _, p := range parts {
		h.Write(p)
	}
	var o B32
	copy(o[:], h.Sum(nil))
	return o
}

func wordBig(v *big.Int) []byte {
	w := make([]byte, 32)
	if v.Sign() >= 0 {
		v.FillBytes(w)
		return w
	}
	// two's complement for int256
	t := new(big.Int).Add(v, new(big.Int).Lsh(big.NewInt(1), 256))
	t.FillBytes(w)
	return w
}
func wordU(v uint64) []byte  { return wordBig(new(big.Int).SetUint64(v)) }
func wordI(v int64) []byte   { return wordBig(big.NewInt(v)) }
func wordAddr(a Addr) []byte { w := make([]byte, 32); copy(w[12:], a[:]); return w }

func addrFromPub(p *secp256k1.PublicKey) Addr {
	h := keccak(p.SerializeUncompressed()[1:])
	var a Addr
	copy(a[:], h[12:])
	return a
}

func domainSeparator(chainID uint64, vault Addr) B32 {
	return keccak(
		keccak([]byte("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")).b(),
		keccak([]byte("DarkPoolPerp")).b(), keccak([]byte("1")).b(), wordU(chainID), wordAddr(vault))
}
func (b B32) b() []byte { return b[:] }

func typedDigest(ds, sh B32) B32 { return keccak([]byte{0x19, 0x01}, ds[:], sh[:]) }

func orderStructHash(t Addr, side uint8, price, size *big.Int, tif uint8, nonce *big.Int) B32 {
	return keccak(keccak([]byte("Order(address trader,uint8 side,uint256 price,uint256 size,uint8 tif,uint256 nonce)")).b(),
		wordAddr(t), wordU(uint64(side)), wordBig(price), wordBig(size), wordU(uint64(tif)), wordBig(nonce))
}
func cancelStructHash(t Addr, oh B32, nonce *big.Int) B32 {
	return keccak(keccak([]byte("Cancel(address trader,bytes32 orderHash,uint256 nonce)")).b(), wordAddr(t), oh[:], wordBig(nonce))
}
func withdrawStructHash(t Addr, amount, nonce *big.Int) B32 {
	return keccak(keccak([]byte("Withdraw(address trader,uint256 amount,uint256 nonce)")).b(), wordAddr(t), wordBig(amount), wordBig(nonce))
}
func queryStructHash(t Addr, nonce *big.Int) B32 {
	return keccak(keccak([]byte("Query(address trader,uint256 nonce)")).b(), wordAddr(t), wordBig(nonce))
}

func authorizeStructHash(t, sess Addr, expiry int64) B32 {
	return keccak(keccak([]byte("Authorize(address trader,address session,uint256 expiry)")).b(), wordAddr(t), wordAddr(sess), wordI(expiry))
}
func revokeStructHash(t, sess Addr, nonce *big.Int) B32 {
	return keccak(keccak([]byte("Revoke(address trader,address session,uint256 nonce)")).b(), wordAddr(t), wordAddr(sess), wordBig(nonce))
}

// sign returns r||s||v with v in {27,28}
func sign(sk *secp256k1.PrivateKey, d B32) []byte {
	c := ecdsa.SignCompact(sk, d[:], false) // [27+recid | r | s]
	out := make([]byte, 65)
	copy(out, c[1:])
	out[64] = c[0]
	return out
}

var halfN = new(big.Int).Rsh(secp256k1.S256().N, 1)

func recoverAddr(d B32, sig []byte) (Addr, bool) {
	var a Addr
	if len(sig) != 65 {
		return a, false
	}
	v := sig[64]
	if v < 27 {
		v += 27
	}
	if v != 27 && v != 28 {
		return a, false
	}
	if new(big.Int).SetBytes(sig[32:64]).Cmp(halfN) > 0 {
		return a, false // reject high-s (malleable)
	}
	c := make([]byte, 65)
	c[0] = v
	copy(c[1:], sig[:64])
	pk, _, err := ecdsa.RecoverCompact(c, d[:])
	if err != nil {
		return a, false
	}
	return addrFromPub(pk), true
}

func x25519Pub(sk [32]byte) [32]byte {
	p, _ := curve25519.X25519(sk[:], curve25519.Basepoint)
	var o [32]byte
	copy(o[:], p)
	return o
}

func eciesKey(shared []byte) []byte {
	k := make([]byte, 32)
	io.ReadFull(hkdf.New(sha256.New, shared, nil, eciesInfo), k)
	return k
}

func eciesEncryptWith(recipient [32]byte, esk [32]byte, nonce [12]byte, pt []byte) []byte {
	epk := x25519Pub(esk)
	shared, _ := curve25519.X25519(esk[:], recipient[:])
	aead, _ := chacha20poly1305.New(eciesKey(shared))
	out := append(append(append([]byte{}, epk[:]...), nonce[:]...), aead.Seal(nil, nonce[:], pt, nil)...)
	return out
}

func eciesEncrypt(recipient [32]byte, pt []byte) []byte {
	var esk [32]byte
	var n [12]byte
	rand.Read(esk[:])
	rand.Read(n[:])
	return eciesEncryptWith(recipient, esk, n, pt)
}

func eciesDecrypt(sk [32]byte, blob []byte) ([]byte, error) {
	if len(blob) < 44+16 {
		return nil, errors.New("envelope too short")
	}
	shared, err := curve25519.X25519(sk[:], blob[:32])
	if err != nil {
		return nil, errors.New("decrypt failed")
	}
	aead, _ := chacha20poly1305.New(eciesKey(shared))
	pt, err := aead.Open(nil, blob[32:44], blob[44:], nil)
	if err != nil {
		return nil, errors.New("decrypt failed")
	}
	return pt, nil
}

const blobPtLen = 288                 // padded plaintext of one blob entry (worst case JSON is 257 bytes)
const blobCtLen = 44 + blobPtLen + 16 // epk || nonce || pt || tag

const evPtLen = 384 // padded plaintext of one event entry
const evCtLen = 44 + evPtLen + 16

// eventTag: like blobTag with a different domain label and the trader's event index i in this batch.
func eventTag(shared []byte, batchID uint64, i uint32) B32 {
	return keccak(shared, wordU(batchID)[24:], be32(i), []byte("darkpool-event-tag-v1"))
}

// blobTag = keccak(ECDH(enclave enc sk, trader rpk) || batchId(8) || "darkpool-blob-tag-v1"): per-batch, unlinkable pseudonym.
func blobTag(shared []byte, batchID uint64) B32 {
	return keccak(shared, wordU(batchID)[24:], []byte("darkpool-blob-tag-v1"))
}

type Wd struct {
	User   Addr
	Amount uint64
}

// batchDigest == Vault.digest: keccak(abi.encode(chainid, vault, batchId, prevRoot, newRoot, blobHash, depositsProcessed, withdrawals))
func batchDigest(chainID uint64, vault Addr, batchID uint64, prev, nw, blob B32, dp uint64, w []Wd) B32 {
	parts := [][]byte{wordU(chainID), wordAddr(vault), wordU(batchID), prev[:], nw[:], blob[:], wordU(dp), wordU(8 * 32), wordU(uint64(len(w)))}
	for _, x := range w {
		parts = append(parts, wordAddr(x.User), wordU(x.Amount))
	}
	return keccak(parts...)
}
