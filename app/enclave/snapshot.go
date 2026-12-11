// Sealed state snapshots: one per batch, bound to (chainId, vault, batchId, newRoot) as AEAD associated data.
package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strconv"
)

const (
	snapVersion  = 1
	mailboxSlack = 1000 // restored mailboxes start this far ahead so open clients (cursor beyond the lost tail) still see new receipts
)

type snapAcct struct {
	Addr    string   `json:"a"`
	Bal     int64    `json:"b"`
	Pos     int64    `json:"p"`
	Entry   int64    `json:"e"`
	Rpk     string   `json:"r,omitempty"`
	Nonce   string   `json:"n"`
	Revoked []string `json:"x,omitempty"`
}
type snapOrder struct {
	Hash   string `json:"h"`
	Trader string `json:"t"`
	Side   uint8  `json:"s"`
	Price  int64  `json:"p"`
	Size   int64  `json:"z"`
	Seq    uint64 `json:"q"`
}
type snapWd struct {
	User   string `json:"u"`
	Amount uint64 `json:"a"`
}
type snapshot struct {
	V         int            `json:"v"`
	ChainID   uint64         `json:"chainId"`
	Vault     string         `json:"vault"`
	NextBatch uint64         `json:"nextBatchId"`
	PrevRoot  string         `json:"prevRoot"`
	DepProc   uint64         `json:"depProc"`
	Seq       uint64         `json:"seq"`
	Accounts  []snapAcct     `json:"accounts"`
	Bids      []snapOrder    `json:"bids"`
	Asks      []snapOrder    `json:"asks"`
	PendingWd []snapWd       `json:"pendingWd"`
	Mailbox   map[string]int `json:"mailbox"`
	Insurance string         `json:"insurance,omitempty"` // added with liquidation; absent in older snapshots
	SocLoss   int64          `json:"socLoss,omitempty"`
}

func snapAAD(chainID uint64, vault Addr, batchID uint64, root B32) []byte {
	return keccak([]byte("darkpool-state-v1"), wordU(chainID), vault[:], wordU(batchID), root[:]).b()
}

func (s *State) toSnapshot() *snapshot {
	sn := &snapshot{V: snapVersion, ChainID: s.ChainID, Vault: hx(s.Vault[:]), NextBatch: s.NextBatchID, PrevRoot: hx(s.PrevRoot[:]), DepProc: s.DepProc, Seq: s.Seq,
		Accounts: []snapAcct{}, Bids: []snapOrder{}, Asks: []snapOrder{}, PendingWd: []snapWd{}, Mailbox: map[string]int{}, SocLoss: s.SocLoss}
	if s.Insurance != (Addr{}) {
		sn.Insurance = hx(s.Insurance[:])
	}
	for _, t := range s.sortedAddrs() {
		a := s.Accounts[t]
		sa := snapAcct{Addr: hx(t[:]), Bal: a.Balance, Pos: a.Pos, Entry: a.Entry, Nonce: a.LastNonce.String()}
		if a.Rpk != nil {
			sa.Rpk = hex.EncodeToString(a.Rpk[:])
		}
		for r := range a.Revoked {
			sa.Revoked = append(sa.Revoked, hx(r[:]))
		}
		sort.Strings(sa.Revoked)
		sn.Accounts = append(sn.Accounts, sa)
	}
	conv := func(in []Resting) []snapOrder {
		out := []snapOrder{}
		for _, r := range in {
			out = append(out, snapOrder{hx(r.Hash[:]), hx(r.Trader[:]), r.Side, r.Price, r.Size, r.Seq})
		}
		return out
	}
	sn.Bids, sn.Asks = conv(s.Bids), conv(s.Asks)
	for _, w := range s.PendingWd {
		sn.PendingWd = append(sn.PendingWd, snapWd{hx(w.User[:]), w.Amount})
	}
	for t, m := range s.Mailbox {
		sn.Mailbox[hx(t[:])] = len(m)
	}
	return sn
}

// sealSnapshot encrypts the current state as the state after batch id (root = its newRoot): 0x01 || nonce(12) || AES-256-GCM(ct).
func (s *State) sealSnapshot(id uint64, root B32) ([]byte, error) {
	pt, err := json.Marshal(s.toSnapshot())
	if err != nil {
		return nil, err
	}
	return s.sealBody(pt, id, root)
}

func (s *State) sealBody(pt []byte, id uint64, root B32) ([]byte, error) {
	gcm, err := newGCM(s.stateKey[:])
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	rand.Read(nonce)
	out := append([]byte{snapVersion}, nonce...)
	return gcm.Seal(out, nonce, pt, snapAAD(s.ChainID, s.Vault, id, root)), nil
}

func newGCM(key []byte) (cipher.AEAD, error) {
	b, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

func decodeHexN(v string, n int) ([]byte, error) {
	if len(v) >= 2 && v[:2] == "0x" {
		v = v[2:]
	}
	b, err := hex.DecodeString(v)
	if err != nil || len(b) != n {
		return nil, errors.New("bad hex field in snapshot")
	}
	return b, nil
}

// restore loads a sealed snapshot into a fresh enclave. chain_id, vault, batch_id (the last settled batch) and state_root come
// from the untrusted host (demo shortcut: the enclave has no light client). Nothing is changed unless every check passes.
func (s *State) restore(p M) (any, error) {
	if s.Configured {
		return nil, errors.New("already configured")
	}
	cid, e1 := pbig(p["chain_id"])
	vault, e2 := paddr(p["vault"])
	bid, e3 := pbig(p["batch_id"])
	root, e4 := p32(p["state_root"])
	if err := firstErr(e1, e2, e3, e4); err != nil {
		return nil, err
	}
	raw, err := base64.StdEncoding.DecodeString(fmt.Sprint(p["snapshot_b64"]))
	if err != nil || len(raw) < 1+12+16 || raw[0] != snapVersion {
		return nil, errors.New("bad snapshot encoding")
	}
	gcm, err := newGCM(s.stateKey[:])
	if err != nil {
		return nil, err
	}
	pt, err := gcm.Open(nil, raw[1:13], raw[13:], snapAAD(cid.Uint64(), vault, bid.Uint64(), root))
	if err != nil {
		return nil, errors.New("snapshot rejected: not sealed by this enclave for this chain, vault, batch and root")
	}
	var sn snapshot
	if err := json.Unmarshal(pt, &sn); err != nil {
		return nil, errors.New("snapshot rejected: bad body")
	}
	if sn.V != snapVersion || sn.ChainID != cid.Uint64() || sn.NextBatch != bid.Uint64()+1 || sn.PrevRoot != hx(root[:]) || sn.Vault != hx(vault[:]) {
		return nil, errors.New("snapshot rejected: header does not match chain")
	}
	ins := Addr{} // snapshots from before liquidation carry no insurance address: the host supplies it
	if v, err := paddr(p["insurance"]); err == nil {
		ins = v
	}
	if sn.Insurance != "" {
		sb, err := decodeHexN(sn.Insurance, 20)
		if err != nil {
			return nil, err
		}
		if ins != (Addr{}) && !bytes.Equal(ins[:], sb) {
			return nil, errors.New("snapshot rejected: insurance address differs from the snapshot")
		}
		copy(ins[:], sb)
	}
	ns := &State{Accounts: map[Addr]*Account{}, Mailbox: map[Addr][]string{}, Events: map[Addr][]M{}, secret: s.secret}
	for _, a := range sn.Accounts {
		ab, err := decodeHexN(a.Addr, 20)
		if err != nil {
			return nil, err
		}
		var t Addr
		copy(t[:], ab)
		nonce, ok := new(big.Int).SetString(a.Nonce, 10)
		if !ok {
			return nil, errors.New("bad nonce in snapshot")
		}
		ac := &Account{Balance: a.Bal, Pos: a.Pos, Entry: a.Entry, LastNonce: nonce}
		if a.Rpk != "" {
			rb, err := decodeHexN(a.Rpk, 32)
			if err != nil {
				return nil, err
			}
			var r [32]byte
			copy(r[:], rb)
			ac.Rpk = &r
		}
		for _, x := range a.Revoked {
			xb, err := decodeHexN(x, 20)
			if err != nil {
				return nil, err
			}
			if ac.Revoked == nil {
				ac.Revoked = map[Addr]bool{}
			}
			var sa Addr
			copy(sa[:], xb)
			ac.Revoked[sa] = true
		}
		ns.Accounts[t] = ac
	}
	conv := func(in []snapOrder) ([]Resting, error) {
		out := []Resting{}
		for _, o := range in {
			h, e1 := decodeHexN(o.Hash, 32)
			t, e2 := decodeHexN(o.Trader, 20)
			if err := firstErr(e1, e2); err != nil {
				return nil, err
			}
			r := Resting{Side: o.Side, Price: o.Price, Size: o.Size, Seq: o.Seq}
			copy(r.Hash[:], h)
			copy(r.Trader[:], t)
			out = append(out, r)
		}
		return out, nil
	}
	if ns.Bids, err = conv(sn.Bids); err != nil {
		return nil, err
	}
	if ns.Asks, err = conv(sn.Asks); err != nil {
		return nil, err
	}
	for _, w := range sn.PendingWd {
		u, err := decodeHexN(w.User, 20)
		if err != nil {
			return nil, err
		}
		wd := Wd{Amount: w.Amount}
		copy(wd.User[:], u)
		ns.PendingWd = append(ns.PendingWd, wd)
	}
	for k, n := range sn.Mailbox {
		tb, err := decodeHexN(k, 20)
		if err != nil {
			return nil, err
		}
		var t Addr
		copy(t[:], tb)
		ns.Mailbox[t] = make([]string, n+mailboxSlack) // empty placeholders, skipped by mailbox()
	}
	// the Merkle root recomputed from the restored accounts must be the root on chain
	addrs := ns.sortedAddrs()
	leaves := make([]B32, 0, len(addrs))
	index := map[Addr]int{}
	open := map[Addr]Opening{}
	for i, t := range addrs {
		a := ns.Accounts[t]
		salt := keccak(s.secret[:], t[:])
		leaves = append(leaves, leafHash(t, a.Balance, a.Pos, a.Entry, salt))
		index[t] = i
		open[t] = Opening{a.Balance, a.Pos, a.Entry, salt}
	}
	levels := buildLevels(leaves)
	if got := levels[len(levels)-1][0]; !bytes.Equal(got[:], root[:]) {
		return nil, errors.New("snapshot rejected: restored accounts do not hash to the chain root")
	}
	s.Accounts, s.Mailbox, s.Events, s.Bids, s.Asks, s.PendingWd = ns.Accounts, ns.Mailbox, ns.Events, ns.Bids, ns.Asks, ns.PendingWd
	s.Insurance, s.SocLoss = ins, sn.SocLoss
	s.ChainID, s.Vault, s.NextBatchID, s.PrevRoot, s.DepProc, s.Seq = cid.Uint64(), vault, sn.NextBatch, root, sn.DepProc, sn.Seq
	s.Tree = &Tree{levels, index, open, bid.Uint64()}
	s.Configured, s.Dirty = true, false
	return M{"ok": true, "next_batch_id": strconv.FormatUint(s.NextBatchID, 10), "accounts": len(s.Accounts), "orders": len(s.Bids) + len(s.Asks)}, nil
}
