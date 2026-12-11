package main

import (
	"encoding/hex"
	"encoding/json"
	"math/big"
	"os"
	"strings"
	"testing"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

func keyOf(b byte) *secp256k1.PrivateKey { return secp256k1.PrivKeyFromBytes(fill(b, 32)) }

// Fixed vector (CONTRACT.md): trader key 01 x32, session key 02 x32, chain 31337, vault 0x22.., expiry 4102444800.
func TestAuthorizeVector(t *testing.T) {
	var vault Addr
	copy(vault[:], fill(0x22, 20))
	tr, se := addrFromPub(keyOf(1).PubKey()), addrFromPub(keyOf(2).PubKey())
	dg := typedDigest(domainSeparator(31337, vault), authorizeStructHash(tr, se, 4102444800))
	sig := sign(keyOf(1), dg)
	want, _ := os.ReadFile("../docs/vectors/authorize.txt")
	got := hex.EncodeToString(se[:]) + "\n" + hex.EncodeToString(dg[:]) + "\n" + hex.EncodeToString(sig)
	if strings.TrimSpace(string(want)) != got {
		t.Fatalf("authorize vector changed:\n%s", got)
	}
}

type env struct {
	s      *State
	trader *secp256k1.PrivateKey
	addr   Addr
	rpk    [32]byte
}

func newEnv() *env {
	s := mk()
	k := keyOf(1)
	e := &env{s: s, trader: k, addr: addrFromPub(k.PubKey()), rpk: [32]byte{5}}
	s.account(e.addr).Balance = 1_000_000_000
	return e
}

func (e *env) authz(sess *secp256k1.PrivateKey, expiry int64) map[string]any {
	sa := addrFromPub(sess.PubKey())
	dg := typedDigest(domainSeparator(e.s.ChainID, e.s.Vault), authorizeStructHash(e.addr, sa, expiry))
	return map[string]any{"session": hx(sa[:]), "expiry": expiry, "sig": hx(sign(e.trader, dg))}
}

func (e *env) query(signer *secp256k1.PrivateKey, au map[string]any, nonce int64) error {
	dg := typedDigest(domainSeparator(e.s.ChainID, e.s.Vault), queryStructHash(e.addr, big.NewInt(nonce)))
	m := map[string]any{"kind": "query", "rpk": hx(e.rpk[:]), "sig": hx(sign(signer, dg)), "query": map[string]any{"trader": hx(e.addr[:]), "nonce": nonce}}
	if au != nil {
		m["auth"] = au
	}
	return e.send(m)
}

func (e *env) revoke(signer *secp256k1.PrivateKey, au map[string]any, sess Addr, nonce int64) error {
	dg := typedDigest(domainSeparator(e.s.ChainID, e.s.Vault), revokeStructHash(e.addr, sess, big.NewInt(nonce)))
	m := map[string]any{"kind": "revoke", "rpk": hx(e.rpk[:]), "sig": hx(sign(signer, dg)), "revoke": map[string]any{"trader": hx(e.addr[:]), "session": hx(sess[:]), "nonce": nonce}}
	if au != nil {
		m["auth"] = au
	}
	return e.send(m)
}

func (e *env) send(m map[string]any) error {
	b, _ := json.Marshal(m)
	_, err := e.s.submit(M{"envelope": hex.EncodeToString(eciesEncrypt(e.s.EncPk, b))})
	return err
}

func wantErr(t *testing.T, err error, sub string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), sub) {
		t.Fatalf("want error %q, got %v", sub, err)
	}
}

func TestSessionAcceptedAndRejected(t *testing.T) {
	e := newEnv()
	sess := keyOf(2)
	au := e.authz(sess, now()+3600)
	if err := e.query(sess, au, 1); err != nil {
		t.Fatal("valid session rejected:", err)
	}
	wantErr(t, e.query(sess, au, 1), "stale nonce")               // replay of the same message
	wantErr(t, e.query(sess, au, 0), "stale nonce")               // older nonce
	wantErr(t, e.query(keyOf(3), au, 2), "bad session signature") // forged: signed by a key that is not the authorized session
	wantErr(t, e.query(sess, nil, 2), "bad signature")            // session signature without authorization
	bad := e.authz(sess, now()+3600)
	bad["sig"] = hx(sign(keyOf(9), typedDigest(domainSeparator(e.s.ChainID, e.s.Vault), authorizeStructHash(e.addr, addrFromPub(sess.PubKey()), now()+3600)))) // authorization not signed by the trader
	wantErr(t, e.query(sess, bad, 3), "bad session authorization")
	other := e.authz(sess, now()+3600)
	other["expiry"] = now() + 7200 // tampered expiry
	wantErr(t, e.query(sess, other, 3), "bad session authorization")
	wantErr(t, e.query(sess, e.authz(sess, now()-1), 3), "session expired")
	wantErr(t, e.query(sess, e.authz(sess, now()+30*24*3600), 3), "session expiry too far")
	if err := e.query(e.trader, nil, 4); err != nil { // the wallet itself still works
		t.Fatal(err)
	}
}

func TestSessionRevoke(t *testing.T) {
	e := newEnv()
	sess := keyOf(2)
	sa := addrFromPub(sess.PubKey())
	au := e.authz(sess, now()+3600)
	if err := e.query(sess, au, 1); err != nil {
		t.Fatal(err)
	}
	// an attacker key cannot revoke (and cannot burn the trader's nonce counter)
	wantErr(t, e.revoke(keyOf(7), nil, sa, 10_000), "bad signature")
	if e.s.account(e.addr).LastNonce.Int64() != 1 {
		t.Fatal("nonce burned by a forged revoke")
	}
	if err := e.revoke(sess, au, sa, 2); err != nil { // the session revokes itself
		t.Fatal(err)
	}
	wantErr(t, e.query(sess, au, 3), "session revoked")
	// wallet-signed revoke of another session
	s2 := keyOf(4)
	au2 := e.authz(s2, now()+3600)
	if err := e.query(s2, au2, 4); err != nil {
		t.Fatal(err)
	}
	if err := e.revoke(e.trader, nil, addrFromPub(s2.PubKey()), 5); err != nil {
		t.Fatal(err)
	}
	wantErr(t, e.query(s2, au2, 6), "session revoked")
}

func (e *env) order(price, size string, nonce int64) error {
	p, _ := new(big.Int).SetString(price, 10)
	z, _ := new(big.Int).SetString(size, 10)
	dg := typedDigest(domainSeparator(e.s.ChainID, e.s.Vault), orderStructHash(e.addr, 0, p, z, 1, big.NewInt(nonce)))
	return e.send(map[string]any{"kind": "order", "rpk": hx(e.rpk[:]), "sig": hx(sign(e.trader, dg)),
		"order": map[string]any{"trader": hx(e.addr[:]), "side": 0, "price": price, "size": size, "tif": 1, "nonce": nonce}})
}

func TestOrderSizeErrorsViaSubmit(t *testing.T) {
	e := newEnv()
	wantErr(t, e.order("60000000000", "0", 1), "size must be > 0")
	wantErr(t, e.order("0", "100000", 2), "price must be > 0")
	wantErr(t, e.order("60000000000", "99999999999999999999", 3), "price/size out of range")
	wantErr(t, e.order("60000000000", "2251799813685249", 4), "price/size out of range")
}
