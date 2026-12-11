// In-memory BTC-PERP continuous CLOB, isolated USDT margin, sequencer, batch builder.
// Units: price = USDT micro (1e-6) per 1 BTC; size = 1e-8 BTC; balance = USDT micro. All int64; products go through big.Int.
package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"golang.org/x/crypto/curve25519"
)

const (
	maxLev    = 10      // isolated margin, fixed 10x (initial margin = 10% of notional)
	maxVal    = 1 << 50 // upper bound for price and size raw values
	maxEvents = 100     // per trader and batch window; every receipt goes on chain, so this bounds blob size and gas
	e8        = 100_000_000
	rfqPerMin = 60
)

type M = map[string]any

type Account struct {
	Balance, Pos, Entry int64
	Rpk                 *[32]byte // view key = last reply key the user supplied
	LastNonce           *big.Int
	Dirty               bool
	Revoked             map[Addr]bool // session keys the trader revoked (never usable again)
}

type Resting struct {
	Hash   B32
	Trader Addr
	Side   uint8
	Price  int64
	Size   int64
	Seq    uint64
}

type Opening struct {
	Bal, Pos, Entry int64
	Salt            B32
}

type Tree struct {
	Levels   [][]B32
	Index    map[Addr]int
	Openings map[Addr]Opening
	BatchID  uint64
}

type State struct {
	mu          sync.Mutex
	Dev         bool
	KeysReady   bool
	sk          *secp256k1.PrivateKey
	Signer      Addr
	encSk       [32]byte
	EncPk       [32]byte
	secret      [32]byte
	stateKey    [32]byte
	ChainID     uint64
	Vault       Addr
	Configured  bool
	IndexPx     int64
	IndexTs     int64
	Accounts    map[Addr]*Account
	Bids, Asks  []Resting
	Seq         uint64
	DepProc     uint64
	PendingWd   []Wd
	Mailbox     map[Addr][]string
	Events      map[Addr][]M // receipts of the current batch window, put on chain encrypted in the next batch blob
	Insurance   Addr         // account that holds the insurance fund (the deployer's deposit); never trades
	SocLoss     int64
	liquidating bool
	lqSize      int64
	lqVal       *big.Int
	NextBatchID uint64
	PrevRoot    B32
	Batches     []M
	Tree        *Tree
	Dirty       bool
	rfqTimes    []int64
}

func newState(dev bool) *State {
	sk, _ := secp256k1.GeneratePrivateKey()
	s := &State{Dev: dev, KeysReady: dev, sk: sk, Signer: addrFromPub(sk.PubKey()), Accounts: map[Addr]*Account{}, Mailbox: map[Addr][]string{}, Events: map[Addr][]M{}}
	rand.Read(s.encSk[:])
	s.EncPk = x25519Pub(s.encSk)
	rand.Read(s.secret[:])
	rand.Read(s.stateKey[:])
	return s
}

func now() int64         { return time.Now().Unix() }
func hx(b []byte) string { return "0x" + hex.EncodeToString(b) }

func pbig(v any) (*big.Int, error) {
	var s string
	switch t := v.(type) {
	case string:
		s = t
	case json.Number:
		s = t.String()
	default:
		return nil, errors.New("missing number")
	}
	b, ok := new(big.Int).SetString(s, 10)
	if !ok || b.Sign() < 0 || b.BitLen() > 255 {
		return nil, fmt.Errorf("bad number %s", s)
	}
	return b, nil
}
func pi64(v any) (int64, error) {
	b, err := pbig(v)
	if err != nil {
		return 0, err
	}
	if !b.IsInt64() || b.Int64() > 1<<60 {
		return 0, errors.New("number too large")
	}
	return b.Int64(), nil
}
func pbytes(v any, n int) ([]byte, error) {
	s, ok := v.(string)
	if !ok {
		return nil, errors.New("missing hex")
	}
	if len(s) >= 2 && s[:2] == "0x" {
		s = s[2:]
	}
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != n {
		return nil, errors.New("bad hex/length")
	}
	return b, nil
}
func paddr(v any) (a Addr, err error) { b, err := pbytes(v, 20); copy(a[:], b); return }
func p32(v any) (a B32, err error)    { b, err := pbytes(v, 32); copy(a[:], b); return }

func mulDiv(a, b, c int64) int64 {
	r := new(big.Int).Mul(big.NewInt(a), big.NewInt(b))
	return r.Quo(r, big.NewInt(c)).Int64()
}
func abs(a int64) int64 {
	if a < 0 {
		return -a
	}
	return a
}
func sgn(a int64) int64 {
	switch {
	case a > 0:
		return 1
	case a < 0:
		return -1
	}
	return 0
}
func upnl(pos, entry, px int64) int64 {
	if pos == 0 {
		return 0
	}
	return mulDiv(pos, px-entry, e8)
}
func notional(pos, px int64) int64 { return mulDiv(abs(pos), px, e8) }

func apply(a *Account, side uint8, size, px int64) (pos, entry, bal int64) {
	signed := size
	if side == 1 {
		signed = -size
	}
	pos, entry, bal = a.Pos, a.Entry, a.Balance
	if pos == 0 || sgn(pos) == sgn(signed) {
		np := pos + signed
		num := new(big.Int).Add(new(big.Int).Mul(big.NewInt(abs(pos)), big.NewInt(entry)), new(big.Int).Mul(big.NewInt(size), big.NewInt(px)))
		entry = num.Quo(num, big.NewInt(abs(np))).Int64()
		pos = np
	} else {
		closing := abs(pos)
		if size < closing {
			closing = size
		}
		bal += mulDiv(sgn(pos)*closing, px-entry, e8)
		np := pos + signed
		if np == 0 {
			entry = 0
		} else if sgn(np) != sgn(pos) {
			entry = px
		}
		pos = np
	}
	return
}

func marginOK(old *Account, np, ne, nb, idx int64) bool {
	if np == 0 {
		return true
	}
	if abs(np) < abs(old.Pos) && sgn(np) == sgn(old.Pos) {
		return true // reducing
	}
	eq := nb + upnl(np, ne, idx)
	return eq > 0 && eq*maxLev >= notional(np, idx)
}

func (s *State) signed(payload M) M {
	p := jsonStr(payload)
	sig := sign(s.sk, keccak([]byte(p)))
	return M{"payload": p, "sig": hx(sig), "signer": hx(s.Signer[:])}
}

func jsonStr(v any) string {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.Encode(v)
	return string(bytes.TrimRight(b.Bytes(), "\n"))
}

func (s *State) emit(t Addr, payload M) {
	a := s.Accounts[t]
	if a == nil || a.Rpk == nil {
		return
	}
	if payload["type"] != "account" { // account views are reads (they carry the Merkle proof); every other receipt goes on chain
		s.Events[t] = append(s.Events[t], payload)
	}
	ct := eciesEncrypt(*a.Rpk, []byte(jsonStr(s.signed(payload))))
	s.Mailbox[t] = append(s.Mailbox[t], hex.EncodeToString(ct))
}

func (s *State) account(t Addr) *Account {
	a := s.Accounts[t]
	if a == nil {
		a = &Account{LastNonce: big.NewInt(0)}
		s.Accounts[t] = a
	}
	return a
}

func (s *State) configure(p M) (any, error) {
	cid, err := pbig(p["chain_id"])
	if err != nil {
		return nil, err
	}
	vault, err := paddr(p["vault"])
	if err != nil {
		return nil, err
	}
	if s.Configured && (s.ChainID != cid.Uint64() || s.Vault != vault) {
		return nil, errors.New("already configured with different chain/vault")
	}
	if !s.Configured {
		s.ChainID, s.Vault = cid.Uint64(), vault
		if ins, err := paddr(p["insurance"]); err == nil {
			s.Insurance = ins
		}
		if v, err := pbig(p["next_batch_id"]); err == nil {
			s.NextBatchID = v.Uint64()
		}
		if r, err := p32(p["prev_root"]); err == nil {
			s.PrevRoot = r
		}
		s.Configured = true
	}
	return M{"ok": true, "next_batch_id": strconv.FormatUint(s.NextBatchID, 10)}, nil
}

func (s *State) setPrice(p M) (any, error) {
	px, err := pi64(p["price"])
	if err != nil || px == 0 {
		return nil, errors.New("bad price")
	}
	s.IndexPx, s.IndexTs = px, now()
	s.scanLiq()
	return M{"ok": true}, nil
}

func (s *State) deposit(p M) (any, error) {
	user, err := paddr(p["user"])
	if err != nil {
		return nil, err
	}
	amount, err := pi64(p["amount"])
	if err != nil {
		return nil, err
	}
	idx, err := pi64(p["index"])
	if err != nil {
		return nil, err
	}
	switch {
	case uint64(idx) < s.DepProc:
		return M{"ok": true, "duplicate": true}, nil
	case uint64(idx) > s.DepProc:
		return nil, fmt.Errorf("deposit gap: expected %d, got %d", s.DepProc, idx)
	}
	a := s.account(user)
	a.Balance += amount
	a.Dirty = true
	s.DepProc++
	s.Dirty = true
	return M{"ok": true, "processed": strconv.FormatUint(s.DepProc, 10)}, nil
}

const maxSessionTTL = 7 * 24 * 3600 // an authorization may not run longer than this from now

// Auth is the trader's EIP-712 Authorize(trader, session, expiry) signature, carried in every envelope that is signed by the session key.
type Auth struct {
	Session Addr
	Expiry  int64
	Sig     []byte
}

func parseAuth(v any) (*Auth, error) {
	if v == nil {
		return nil, nil
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("bad auth")
	}
	sess, e1 := paddr(m["session"])
	exp, e2 := pi64(m["expiry"])
	sg, e3 := pbytes(m["sig"], 65)
	if err := firstErr(e1, e2, e3); err != nil {
		return nil, errors.New("bad auth")
	}
	return &Auth{sess, exp, sg}, nil
}

// signerOK: the envelope signature must come from the trader, or from a session key the trader authorized
// (valid Authorize signature, not expired, expiry within maxSessionTTL, not revoked).
func (s *State) signerOK(t Addr, dg B32, sig []byte, au *Auth) error {
	a, ok := recoverAddr(dg, sig)
	if !ok {
		return errors.New("bad signature")
	}
	if au == nil {
		if a != t {
			return errors.New("bad signature")
		}
		return nil
	}
	if a != au.Session {
		return errors.New("bad session signature")
	}
	ds := domainSeparator(s.ChainID, s.Vault)
	if g, ok := recoverAddr(typedDigest(ds, authorizeStructHash(t, au.Session, au.Expiry)), au.Sig); !ok || g != t {
		return errors.New("bad session authorization")
	}
	if n := now(); au.Expiry < n {
		return errors.New("session expired")
	} else if au.Expiry > n+maxSessionTTL {
		return errors.New("session expiry too far")
	}
	if s.account(t).Revoked[au.Session] {
		return errors.New("session revoked")
	}
	return nil
}

func (s *State) auth(t Addr, dg B32, sig []byte, nonce *big.Int, rpk [32]byte, au *Auth) error {
	if err := s.signerOK(t, dg, sig, au); err != nil {
		return err
	}
	a := s.account(t)
	if nonce.Cmp(a.LastNonce) <= 0 {
		return errors.New("stale nonce")
	}
	a.LastNonce = nonce
	if a.Rpk == nil || *a.Rpk != rpk {
		r := rpk
		a.Rpk = &r
		a.Dirty = true // view key (re)registered: re-encrypt blob next batch
	}
	return nil
}

func (s *State) submit(p M) (any, error) {
	if !s.Configured {
		return nil, errors.New("not configured")
	}
	es, _ := p["envelope"].(string)
	if len(es) > 2 && es[:2] == "0x" {
		es = es[2:]
	}
	env, err := hex.DecodeString(es)
	if err != nil {
		return nil, errors.New("bad hex")
	}
	pt, err := eciesDecrypt(s.encSk, env)
	if err != nil {
		return nil, err
	}
	var m M
	dec := json.NewDecoder(bytes.NewReader(pt))
	dec.UseNumber()
	if dec.Decode(&m) != nil {
		return nil, errors.New("bad plaintext json")
	}
	rb, err := pbytes(m["rpk"], 32)
	if err != nil {
		return nil, err
	}
	var rpk [32]byte
	copy(rpk[:], rb)
	ss, _ := m["sig"].(string)
	if len(ss) > 2 && ss[:2] == "0x" {
		ss = ss[2:]
	}
	sig, err := hex.DecodeString(ss)
	if err != nil {
		return nil, errors.New("bad sig")
	}
	au, err := parseAuth(m["auth"])
	if err != nil {
		return nil, err
	}
	ds := domainSeparator(s.ChainID, s.Vault)
	kind, _ := m["kind"].(string)
	sub, _ := m[kind].(map[string]any)
	switch kind {
	case "order":
		trader, e1 := paddr(sub["trader"])
		side, e2 := pi64(sub["side"])
		price, e3 := pbig(sub["price"])
		size, e4 := pbig(sub["size"])
		tif, e5 := pi64(sub["tif"])
		nonce, e6 := pbig(sub["nonce"])
		if err := firstErr(e1, e2, e3, e4, e5, e6); err != nil {
			return nil, err
		}
		if side > 1 || tif > 1 {
			return nil, errors.New("bad side/tif")
		}
		dg := typedDigest(ds, orderStructHash(trader, uint8(side), price, size, uint8(tif), nonce))
		if err := s.auth(trader, dg, sig, nonce, rpk, au); err != nil {
			return nil, err
		}
		if !price.IsInt64() || !size.IsInt64() || price.Int64() < 0 || size.Int64() < 0 || price.Int64() > maxVal || size.Int64() > maxVal {
			return nil, errors.New("price/size out of range")
		}
		return s.place(trader, dg, uint8(side), price.Int64(), size.Int64(), uint8(tif))
	case "cancel":
		trader, e1 := paddr(sub["trader"])
		oh, e2 := p32(sub["orderHash"])
		nonce, e3 := pbig(sub["nonce"])
		if err := firstErr(e1, e2, e3); err != nil {
			return nil, err
		}
		dg := typedDigest(ds, cancelStructHash(trader, oh, nonce))
		if err := s.auth(trader, dg, sig, nonce, rpk, au); err != nil {
			return nil, err
		}
		n0 := len(s.Bids) + len(s.Asks)
		keep := func(b []Resting) []Resting {
			o := b[:0]
			for _, r := range b {
				if !(r.Hash == oh && r.Trader == trader) {
					o = append(o, r)
				}
			}
			return o
		}
		s.Bids, s.Asks = keep(s.Bids), keep(s.Asks)
		s.Seq++
		s.emit(trader, M{"type": "cancel", "orderHash": hx(oh[:]), "seq": s.Seq, "ts": now(), "ok": n0 != len(s.Bids)+len(s.Asks)})
		return M{"seq": s.Seq}, nil
	case "withdraw":
		trader, e1 := paddr(sub["trader"])
		amount, e2 := pbig(sub["amount"])
		nonce, e3 := pbig(sub["nonce"])
		if err := firstErr(e1, e2, e3); err != nil {
			return nil, err
		}
		dg := typedDigest(ds, withdrawStructHash(trader, amount, nonce))
		if err := s.auth(trader, dg, sig, nonce, rpk, au); err != nil {
			return nil, err
		}
		if trader == s.Insurance {
			return nil, errors.New("the insurance account cannot withdraw")
		}
		a := s.Accounts[trader]
		idx := s.IndexPx
		eq := a.Balance + upnl(a.Pos, a.Entry, idx)
		avail := min64(a.Balance, eq-notional(a.Pos, idx)/maxLev)
		if amount.Sign() == 0 || !amount.IsInt64() || amount.Int64() > avail {
			s.Seq++
			s.emit(trader, M{"type": "reject", "reason": "withdraw exceeds available margin", "available": strconv.FormatInt(max64(avail, 0), 10), "seq": s.Seq, "ts": now()})
			return nil, fmt.Errorf("withdraw exceeds available %d", max64(avail, 0))
		}
		a.Balance -= amount.Int64()
		a.Dirty = true
		s.PendingWd = append(s.PendingWd, Wd{trader, amount.Uint64()})
		s.Dirty = true
		s.Seq++
		s.emit(trader, M{"type": "withdraw", "amount": amount.String(), "nonce": nonce.String(), "status": "queued_for_next_batch", "seq": s.Seq, "ts": now()})
		return M{"seq": s.Seq}, nil
	case "revoke": // signed by the trader, or by the session key being revoked (still needs its Authorize signature)
		trader, e1 := paddr(sub["trader"])
		sess, e2 := paddr(sub["session"])
		nonce, e3 := pbig(sub["nonce"])
		if err := firstErr(e1, e2, e3); err != nil {
			return nil, err
		}
		if au != nil && au.Session != sess {
			return nil, errors.New("can only revoke own session")
		}
		dg := typedDigest(ds, revokeStructHash(trader, sess, nonce))
		if err := s.auth(trader, dg, sig, nonce, rpk, au); err != nil {
			return nil, err
		}
		a := s.account(trader)
		if a.Revoked == nil {
			a.Revoked = map[Addr]bool{}
		}
		a.Revoked[sess] = true
		s.Seq++
		s.emit(trader, M{"type": "revoke", "session": hx(sess[:]), "seq": s.Seq, "ts": now()})
		return M{"seq": s.Seq}, nil
	case "query":
		trader, e1 := paddr(sub["trader"])
		nonce, e2 := pbig(sub["nonce"])
		if err := firstErr(e1, e2); err != nil {
			return nil, err
		}
		dg := typedDigest(ds, queryStructHash(trader, nonce))
		if err := s.auth(trader, dg, sig, nonce, rpk, au); err != nil {
			return nil, err
		}
		s.Seq++
		s.emit(trader, s.accountView(trader))
		return M{"seq": s.Seq}, nil
	}
	return nil, fmt.Errorf("unknown kind %s", kind)
}

func firstErr(es ...error) error {
	for _, e := range es {
		if e != nil {
			return e
		}
	}
	return nil
}
func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}
func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
func i2s(v int64) string { return strconv.FormatInt(v, 10) }

func (s *State) accountView(t Addr) M {
	a := s.Accounts[t]
	if a == nil {
		a = &Account{}
	}
	idx := s.IndexPx
	eq := a.Balance + upnl(a.Pos, a.Entry, idx)
	orders := []M{}
	for _, r := range append(append([]Resting{}, s.Bids...), s.Asks...) {
		if r.Trader == t {
			orders = append(orders, M{"orderHash": hx(r.Hash[:]), "side": r.Side, "price": i2s(r.Price), "size": i2s(r.Size)})
		}
	}
	v := M{"type": "account", "trader": hx(t[:]), "ts": now(), "index": i2s(idx), "balance": i2s(a.Balance), "pos": i2s(a.Pos), "entry": i2s(a.Entry),
		"uPnl": i2s(upnl(a.Pos, a.Entry, idx)), "equity": i2s(eq), "available": i2s(max64(min64(a.Balance, eq-notional(a.Pos, idx)/maxLev), 0)),
		"openOrders": orders, "committed": nil}
	if tr := s.Tree; tr != nil {
		if i, ok := tr.Index[t]; ok {
			op := tr.Openings[t]
			proof := []string{}
			for _, p := range proofFor(tr.Levels, i) {
				proof = append(proof, hx(p[:]))
			}
			root := tr.Levels[len(tr.Levels)-1][0]
			v["committed"] = M{"batchId": strconv.FormatUint(tr.BatchID, 10), "root": hx(root[:]), "balance": i2s(op.Bal), "pos": i2s(op.Pos), "entry": i2s(op.Entry),
				"salt": hx(op.Salt[:]), "leaf": hx(tr.Levels[0][i][:]), "proof": proof}
		}
	}
	return v
}

func (s *State) place(trader Addr, hash B32, side uint8, price, size int64, tif uint8) (any, error) {
	if price <= 0 {
		return nil, errors.New("price must be > 0")
	}
	if size <= 0 {
		return nil, errors.New("size must be > 0")
	}
	if trader == s.Insurance {
		return nil, errors.New("the insurance account cannot trade")
	}
	if !s.liquidating && len(s.Events[trader]) >= maxEvents {
		return nil, errors.New("rate limited: too many orders in this batch window, retry in a few seconds")
	}
	if s.IndexPx == 0 {
		return nil, errors.New("no index price yet")
	}
	s.Seq++
	seq := s.Seq
	idx := s.IndexPx
	if !s.liquidating {
		s.emit(trader, M{"type": "ack", "orderHash": hx(hash[:]), "seq": seq, "ts": now(), "side": side, "price": i2s(price), "size": i2s(size), "tif": tif})
	}
	remaining := size
	rejected := ""
	book := func() *[]Resting {
		if side == 0 {
			return &s.Asks
		}
		return &s.Bids
	}
	for remaining > 0 {
		bk := book()
		if len(*bk) == 0 {
			break
		}
		m := (*bk)[0]
		crosses := m.Price <= price
		if side == 1 {
			crosses = m.Price >= price
		}
		if !crosses {
			break
		}
		if m.Trader == trader {
			*bk = (*bk)[1:]
			s.emit(m.Trader, M{"type": "cancel", "orderHash": hx(m.Hash[:]), "seq": seq, "ts": now(), "ok": true, "reason": "self-trade prevention"})
			continue
		}
		q := remaining
		if m.Size < q {
			q = m.Size
		}
		ta, ma := s.account(trader), s.account(m.Trader)
		tp, te, tb := apply(ta, side, q, m.Price)
		mp, me, mb := apply(ma, 1-side, q, m.Price)
		if !marginOK(ma, mp, me, mb, idx) {
			*bk = (*bk)[1:]
			s.emit(m.Trader, M{"type": "cancel", "orderHash": hx(m.Hash[:]), "seq": seq, "ts": now(), "ok": true, "reason": "insufficient margin"})
			continue
		}
		if !marginOK(ta, tp, te, tb, idx) {
			rejected = "insufficient margin"
			break
		}
		ta.Pos, ta.Entry, ta.Balance, ta.Dirty = tp, te, tb, true
		ma.Pos, ma.Entry, ma.Balance, ma.Dirty = mp, me, mb, true
		s.Dirty = true
		if q == m.Size {
			*bk = (*bk)[1:]
		} else {
			(*bk)[0].Size -= q
		}
		remaining -= q
		if s.liquidating {
			s.lqSize += q
			s.lqVal.Add(s.lqVal, new(big.Int).Mul(big.NewInt(q), big.NewInt(m.Price)))
		}
		s.emit(trader, M{"type": "fill", "orderHash": hx(hash[:]), "seq": seq, "ts": now(), "role": "taker", "side": side, "price": i2s(m.Price), "size": i2s(q), "index": i2s(idx), "pos": i2s(tp), "balance": i2s(tb)})
		s.emit(m.Trader, M{"type": "fill", "orderHash": hx(m.Hash[:]), "seq": seq, "ts": now(), "role": "maker", "side": 1 - side, "price": i2s(m.Price), "size": i2s(q), "index": i2s(idx), "pos": i2s(mp), "balance": i2s(mb)})
	}
	switch {
	case rejected != "":
		s.emit(trader, M{"type": "reject", "orderHash": hx(hash[:]), "reason": rejected, "seq": seq, "ts": now(), "unfilled": i2s(remaining)})
	case remaining > 0 && tif == 0:
		r := Resting{hash, trader, side, price, remaining, seq}
		if side == 0 {
			s.Bids = append(s.Bids, r)
			sort.SliceStable(s.Bids, func(i, j int) bool {
				a, b := s.Bids[i], s.Bids[j]
				return a.Price > b.Price || (a.Price == b.Price && a.Seq < b.Seq)
			})
		} else {
			s.Asks = append(s.Asks, r)
			sort.SliceStable(s.Asks, func(i, j int) bool {
				a, b := s.Asks[i], s.Asks[j]
				return a.Price < b.Price || (a.Price == b.Price && a.Seq < b.Seq)
			})
		}
	case remaining > 0 && !s.liquidating:
		s.emit(trader, M{"type": "cancel", "orderHash": hx(hash[:]), "seq": seq, "ts": now(), "ok": true, "reason": "IOC remainder", "unfilled": i2s(remaining)})
	}
	s.scanLiq()
	return M{"seq": seq, "orderHash": hx(hash[:])}, nil
}

func (s *State) mailbox(p M) (any, error) {
	t, err := paddr(p["trader"])
	if err != nil {
		return nil, err
	}
	after := 0
	if v, err := pi64(p["after"]); err == nil {
		after = int(v)
	}
	items := []M{}
	for i, c := range s.Mailbox[t] {
		if i >= after && c != "" {
			items = append(items, M{"i": i + 1, "ct": c})
		}
	}
	return M{"items": items}, nil
}

func bandClass(sz int64) string {
	switch {
	case sz == 0:
		return "none"
	case sz < 50_000_000:
		return "low"
	case sz < 500_000_000:
		return "med"
	}
	return "high"
}

// depth: resting size on `side` (0 = bids) within bp/10000 of index
func (s *State) depth(side uint8, bp int64) (sum int64) {
	idx := s.IndexPx
	if side == 0 {
		for _, r := range s.Bids {
			if r.Price*10000 >= idx*(10000-bp) {
				sum += r.Size
			}
		}
	} else {
		for _, r := range s.Asks {
			if r.Price*10000 <= idx*(10000+bp) {
				sum += r.Size
			}
		}
	}
	return
}

func (s *State) bands() (any, error) {
	if s.IndexPx == 0 {
		return nil, errors.New("no index price yet")
	}
	c := func(side uint8, bp int64) string { return bandClass(s.depth(side, bp)) }
	return s.signed(M{"type": "bands", "ts": now(), "index": i2s(s.IndexPx),
		"bid": M{"p10": c(0, 10), "p50": c(0, 50)}, "ask": M{"p10": c(1, 10), "p50": c(1, 50)},
		"note": "coarse: low<0.5 BTC, med<5 BTC, high>=5 BTC within +-0.1% / +-0.5% of index"}), nil
}

func (s *State) rfq(p M) (any, error) {
	t := now()
	keep := s.rfqTimes[:0]
	for _, x := range s.rfqTimes {
		if t-x < 60 {
			keep = append(keep, x)
		}
	}
	s.rfqTimes = keep
	if len(s.rfqTimes) >= rfqPerMin {
		return nil, errors.New("rate limited") // simple global counter; per-account limits cut per review
	}
	s.rfqTimes = append(s.rfqTimes, t)
	side, err := pi64(p["side"])
	if err != nil || side > 1 {
		return nil, errors.New("bad side")
	}
	size, err := pi64(p["size"])
	if err != nil {
		return nil, err
	}
	if s.IndexPx == 0 {
		return nil, errors.New("no index price yet")
	}
	avail := s.depth(uint8(1-side), 50)
	ans := "partial"
	if avail == 0 {
		ans = "none"
	} else if avail >= size {
		ans = "full"
	}
	return s.signed(M{"type": "rfq", "ts": t, "side": side, "size": i2s(size), "answer": ans, "window": "+-0.5% of index"}), nil
}

func (s *State) salt(t Addr) B32 { return keccak(s.secret[:], t[:]) }

func leafHash(t Addr, bal, pos, entry int64, salt B32) B32 {
	return keccak(wordAddr(t), wordI(bal), wordI(pos), wordI(entry), salt[:])
}

func (s *State) sortedAddrs() []Addr {
	out := make([]Addr, 0, len(s.Accounts))
	for a := range s.Accounts {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return bytes.Compare(out[i][:], out[j][:]) < 0 })
	return out
}

// buildBlob: 0x01 || batchId(8) || nAcc(4) || nEv(4) || accCtLen(2) || evCtLen(2) || nAcc x (tag(32) || ct) || nEv x (tag(32) || ct).
// Both sections are sorted by tag, every entry of a section has the same length and no address appears anywhere.
// Account tag = blobTag(ECDH(encSk, rpk), batchId); event tag = eventTag(.., batchId, i) with i the trader's event index in this batch.
// Only the enclave and the owner of rpk can compute them.
func (s *State) buildBlob(id uint64, addrs []Addr, open map[Addr]Opening) []byte {
	type ent struct{ tag, ct []byte }
	var acc, evs []ent
	for _, t := range addrs {
		a := s.Accounts[t]
		if a.Rpk == nil {
			continue
		}
		shared, _ := curve25519.X25519(s.encSk[:], a.Rpk[:])
		if a.Dirty {
			o := open[t]
			pt := []byte(jsonStr(M{"batchId": strconv.FormatUint(id, 10), "trader": hx(t[:]), "balance": i2s(o.Bal), "pos": i2s(o.Pos), "entry": i2s(o.Entry), "salt": hx(o.Salt[:])}))
			tag := blobTag(shared, id)
			acc = append(acc, ent{tag[:], eciesEncrypt(*a.Rpk, padTo(pt, blobPtLen))})
		}
		for i, p := range s.Events[t] {
			pt := []byte(jsonStr(M{"batchId": strconv.FormatUint(id, 10), "i": i, "ev": p}))
			if len(pt) > evPtLen { // cannot happen for the receipts we emit (see test); keep the entry size fixed anyway
				pt = []byte(jsonStr(M{"batchId": strconv.FormatUint(id, 10), "i": i, "ev": M{"type": p["type"], "orderHash": p["orderHash"], "seq": p["seq"]}}))
			}
			tag := eventTag(shared, id, uint32(i))
			evs = append(evs, ent{tag[:], eciesEncrypt(*a.Rpk, padTo(pt, evPtLen))})
		}
	}
	byTag := func(es []ent) { sort.Slice(es, func(i, j int) bool { return bytes.Compare(es[i].tag, es[j].tag) < 0 }) }
	byTag(acc)
	byTag(evs)
	out := append([]byte{1}, wordU(id)[24:]...)
	out = append(out, be32(uint32(len(acc)))...)
	out = append(out, be32(uint32(len(evs)))...)
	out = append(out, be32(blobCtLen<<16|evCtLen)...)
	for _, e := range append(acc, evs...) {
		out = append(append(out, e.tag...), e.ct...)
	}
	return out
}

func padTo(pt []byte, n int) []byte {
	if len(pt) > n {
		panic("blob entry too long")
	}
	return append(pt, bytes.Repeat([]byte{' '}, n-len(pt))...)
}

func be32(v uint32) []byte { return []byte{byte(v >> 24), byte(v >> 16), byte(v >> 8), byte(v)} }

func (s *State) maybeBatch() M {
	if !s.Configured || (!s.Dirty && len(s.Events) == 0) {
		return nil
	}
	addrs := s.sortedAddrs()
	leaves := make([]B32, 0, len(addrs))
	index := map[Addr]int{}
	open := map[Addr]Opening{}
	for i, t := range addrs {
		a := s.Accounts[t]
		salt := s.salt(t)
		leaves = append(leaves, leafHash(t, a.Balance, a.Pos, a.Entry, salt))
		index[t] = i
		open[t] = Opening{a.Balance, a.Pos, a.Entry, salt}
	}
	levels := buildLevels(leaves)
	root := levels[len(levels)-1][0]
	id := s.NextBatchID
	blob := s.buildBlob(id, addrs, open)
	blobHash := keccak(blob)
	wd := s.PendingWd
	s.PendingWd = nil
	dg := batchDigest(s.ChainID, s.Vault, id, s.PrevRoot, root, blobHash, s.DepProc, wd)
	sig := sign(s.sk, dg)
	wds := []M{}
	for _, w := range wd {
		wds = append(wds, M{"user": hx(w.User[:]), "amount": strconv.FormatUint(w.Amount, 10)})
	}
	rec := M{"batchId": strconv.FormatUint(id, 10), "prevRoot": hx(s.PrevRoot[:]), "newRoot": hx(root[:]), "blobHash": hx(blobHash[:]),
		"depositsProcessed": strconv.FormatUint(s.DepProc, 10), "withdrawals": wds, "sig": hx(sig), "signer": hx(s.Signer[:]), "blob": hx(blob), "ts": now()}
	s.PrevRoot = root
	s.NextBatchID++
	s.Tree = &Tree{levels, index, open, id}
	for _, a := range s.Accounts {
		a.Dirty = false
	}
	s.Dirty = false
	s.Events = map[Addr][]M{}
	snap, err := s.sealSnapshot(id, root)
	if err != nil {
		panic(err)
	}
	for _, b := range s.Batches {
		delete(b, "snapshot") // only the newest snapshot is ever needed from the enclave
	}
	rec["snapshot"] = base64.StdEncoding.EncodeToString(snap)
	s.Batches = append(s.Batches, rec)
	return rec
}

func (s *State) batches(p M) (any, error) {
	out := []M{}
	since, err := pi64(p["since"])
	for _, b := range s.Batches {
		id, _ := strconv.ParseInt(b["batchId"].(string), 10, 64)
		if err != nil || id >= since {
			out = append(out, b)
		}
	}
	return M{"batches": out}, nil
}

func buildLevels(leaves []B32) [][]B32 {
	if len(leaves) == 0 {
		return [][]B32{{B32{}}}
	}
	levels := [][]B32{leaves}
	for len(levels[len(levels)-1]) > 1 {
		cur := levels[len(levels)-1]
		var next []B32
		for i := 0; i < len(cur); i += 2 {
			if i+1 < len(cur) {
				next = append(next, hashPair(cur[i], cur[i+1]))
			} else {
				next = append(next, cur[i]) // odd node promoted
			}
		}
		levels = append(levels, next)
	}
	return levels
}

func hashPair(a, b B32) B32 {
	if bytes.Compare(a[:], b[:]) > 0 {
		a, b = b, a
	}
	return keccak(a[:], b[:])
}

func proofFor(levels [][]B32, i int) []B32 {
	var out []B32
	for _, l := range levels[:len(levels)-1] {
		if sib := i ^ 1; sib < len(l) {
			out = append(out, l[sib])
		}
		i /= 2
	}
	return out
}
