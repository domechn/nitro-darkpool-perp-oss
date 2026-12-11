package main

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"golang.org/x/crypto/curve25519"
	"testing"
)

func mk() *State {
	s := newState(true)
	s.Configured, s.ChainID, s.IndexPx = true, 31337, 60_000_000_000
	for i := range s.Vault {
		s.Vault[i] = 0x22
	}
	return s
}

func acct(s *State, n byte, bal int64) Addr {
	var a Addr
	for i := range a {
		a[i] = n
	}
	ac := s.account(a)
	ac.Balance = bal
	r := [32]byte{5}
	ac.Rpk = &r
	return a
}

func h(n byte) (b B32) { b[0] = n; return }

func TestMatchFillAndPnl(t *testing.T) {
	s := mk()
	m, tk := acct(s, 1, 100_000_000_000), acct(s, 2, 100_000_000_000)
	s.place(m, h(1), 1, 60_000_000_000, 100_000_000, 0)
	s.place(tk, h(2), 0, 60_010_000_000, 50_000_000, 1)
	if s.Accounts[tk].Pos != 50_000_000 || s.Accounts[m].Pos != -50_000_000 || s.Asks[0].Size != 50_000_000 {
		t.Fatal("fill")
	}
	s.place(m, h(3), 0, 59_000_000_000, 10_000_000, 0)
	s.place(tk, h(4), 1, 59_000_000_000, 10_000_000, 1)
	if s.Accounts[tk].Balance != 100_000_000_000-100_000_000 || s.Accounts[tk].Pos != 40_000_000 {
		t.Fatalf("pnl %d %d", s.Accounts[tk].Balance, s.Accounts[tk].Pos)
	}
}

func TestMarginRejectsOversize(t *testing.T) {
	s := mk()
	m, tk := acct(s, 1, 1_000_000_000_000), acct(s, 2, 1_000_000_000)
	s.place(m, h(1), 1, 60_000_000_000, 100_000_000, 0)
	s.place(tk, h(2), 0, 60_000_000_000, 100_000_000, 1)
	if s.Accounts[tk].Pos != 0 {
		t.Fatal("margin")
	}
}

func TestMerkleProofs(t *testing.T) {
	var leaves []B32
	for i := 0; i < 5; i++ {
		leaves = append(leaves, keccak([]byte{byte(i)}))
	}
	lv := buildLevels(leaves)
	root := lv[len(lv)-1][0]
	for i, l := range leaves {
		x := l
		for _, p := range proofFor(lv, i) {
			x = hashPair(x, p)
		}
		if x != root {
			t.Fatalf("proof %d", i)
		}
	}
}

func TestBandsAndRfq(t *testing.T) {
	s := mk()
	m := acct(s, 1, 1_000_000_000_000)
	s.place(m, h(1), 1, 60_030_000_000, 200_000_000, 0)
	s.place(m, h(2), 1, 60_200_000_000, 600_000_000, 0)
	b, _ := s.bands()
	var p M
	json.Unmarshal([]byte(b.(M)["payload"].(string)), &p)
	if p["ask"].(map[string]any)["p10"] != "med" || p["ask"].(map[string]any)["p50"] != "high" || p["bid"].(map[string]any)["p10"] != "none" {
		t.Fatal(p)
	}
	r, _ := s.rfq(M{"side": "0", "size": "900000000"})
	json.Unmarshal([]byte(r.(M)["payload"].(string)), &p)
	if p["answer"] != "partial" {
		t.Fatal(p)
	}
}

func TestPlaceRejectsBadPriceSize(t *testing.T) {
	s := mk()
	a := acct(s, 1, 1_000_000_000_000)
	if _, err := s.place(a, h(1), 0, 60_000_000_000, 0, 0); err == nil || err.Error() != "size must be > 0" {
		t.Fatal(err)
	}
	if _, err := s.place(a, h(2), 0, 0, 1, 0); err == nil || err.Error() != "price must be > 0" {
		t.Fatal(err)
	}
	if _, err := s.place(a, h(3), 0, 60_000_000_000, 1, 0); err != nil {
		t.Fatal(err)
	}
}

var h1 = h(1)

func TestBlobPrivacyAndOwnerPath(t *testing.T) {
	s := mk()
	s.encSk = [32]byte{7}
	s.EncPk = x25519Pub(s.encSk)
	var sks [3][32]byte
	var traders [3]Addr
	for i := range traders {
		traders[i] = acct(s, byte(i+1), 100_000_000_000)
		sks[i] = [32]byte{8, byte(0x40 + i)} // X25519 clamps the low bits of byte 0
		pk := x25519Pub(sks[i])
		s.Accounts[traders[i]].Rpk = &pk
	}
	s.place(traders[0], h(1), 1, 60_000_000_000, 100_000_000, 0)               // rests: ack
	s.place(traders[1], h(2), 0, 60_010_000_000, 50_000_000, 1)                // fills: ack, fill, fill, IOC cancel
	s.emit(traders[0], M{"type": "cancel", "orderHash": hx(h1[:]), "seq": 99}) // cancel receipt
	s.Dirty = true
	rec := s.maybeBatch()
	blob, _ := hex.DecodeString(rec["blob"].(string)[2:])
	if keccak(blob) != mustB32(t, rec["blobHash"].(string)) {
		t.Fatal("blobHash")
	}
	nAcc, nEv := int(binary.BigEndian.Uint32(blob[9:])), int(binary.BigEndian.Uint32(blob[13:]))
	if want := 21 + nAcc*(32+blobCtLen) + nEv*(32+evCtLen); len(blob) != want || nAcc != 2 {
		t.Fatalf("entries not equal length: %d bytes, want %d, nAcc %d nEv %d", len(blob), want, nAcc, nEv)
	}
	for _, a := range traders {
		if bytes.Contains(blob, a[:]) || bytes.Contains(bytes.ToLower(blob), []byte(hex.EncodeToString(a[:]))) {
			t.Fatal("trader address leaks in blob")
		}
	}
	evAt := func(i int) []byte { o := 21 + nAcc*(32+blobCtLen) + i*(32+evCtLen); return blob[o : o+32+evCtLen] }
	types := map[string]int{}
	total := 0
	for i := range traders { // owner: only rpk sk + public enc key
		shared, _ := curve25519.X25519(sks[i][:], s.EncPk[:])
		tag := blobTag(shared, 0)
		var found []byte
		for o := 21; o < 21+nAcc*(32+blobCtLen); o += 32 + blobCtLen {
			if bytes.Equal(blob[o:o+32], tag[:]) {
				found = blob[o+32 : o+32+blobCtLen]
			}
		}
		if i < 2 { // trader 2 has no change and no events: nothing of it is on chain
			if pt, err := eciesDecrypt(sks[i], found); found == nil || err != nil || !bytes.Contains(pt, []byte(hx(traders[i][:]))) {
				t.Fatalf("owner account entry %d: %v", i, err)
			}
		} else if found != nil {
			t.Fatal("unchanged account has an entry")
		}
		for k := uint32(0); ; k++ { // events: i = 0,1,2.. until a tag is missing
			et := eventTag(shared, 0, k)
			var ct []byte
			for j := 0; j < nEv; j++ {
				if e := evAt(j); bytes.Equal(e[:32], et[:]) {
					ct = e[32:]
				}
			}
			if ct == nil {
				break
			}
			pt, err := eciesDecrypt(sks[i], ct)
			if err != nil {
				t.Fatal("event decrypt")
			}
			var ev struct {
				I  uint32 `json:"i"`
				Ev M      `json:"ev"`
			}
			if json.Unmarshal(pt, &ev) != nil || ev.I != k {
				t.Fatal("event parse")
			}
			types[ev.Ev["type"].(string)]++
			total++
		}
		if i < 2 {
			if _, err := eciesDecrypt(sks[(i+1)%3], found); err == nil {
				t.Fatal("other key decrypts")
			}
		}
	}
	if total != nEv || types["ack"] != 2 || types["fill"] != 2 || types["cancel"] != 1 {
		t.Fatalf("events found %d of %d: %v", total, nEv, types)
	}
	s.Dirty = false
	if s.maybeBatch() != nil {
		t.Fatal("no batch without changes or events")
	}
	s.place(traders[0], h(5), 1, 60_000_000_000, 100_000_000, 0)
	if s.maybeBatch() == nil {
		t.Fatal("an order-only change must build a batch")
	}
}

func TestEventWorstCaseFits(t *testing.T) {
	big := "-9223372036854775808"
	p := M{"type": "fill", "orderHash": hx(h1[:]), "seq": uint64(1) << 63, "ts": now(), "role": "maker", "side": 1, "price": big, "size": big, "index": big, "pos": big, "balance": big}
	pt := jsonStr(M{"batchId": "18446744073709551615", "i": 4294967295, "ev": p})
	if len(pt) > evPtLen {
		t.Fatalf("worst-case event %d > %d", len(pt), evPtLen)
	}
	t.Log("worst-case fill event bytes:", len(pt))
}

func mustB32(t *testing.T, h string) (b B32) {
	d, err := hex.DecodeString(h[2:])
	if err != nil {
		t.Fatal(err)
	}
	copy(b[:], d)
	return
}

func TestTinySizeAllowedZeroRejectedAndRateLimit(t *testing.T) {
	s := mk()
	a := acct(s, 1, 100_000_000_000)
	if _, err := s.place(a, h(1), 0, 50_000_000_000, 1, 0); err != nil {
		t.Fatal("1e-8 BTC must be accepted:", err)
	}
	if _, err := s.place(a, h(2), 0, 50_000_000_000, 0, 0); err == nil || err.Error() != "size must be > 0" {
		t.Fatal("zero size", err)
	}
	var err error
	for i := 0; i < maxEvents+5 && err == nil; i++ {
		_, err = s.place(a, h(byte(10+i)), 0, 50_000_000_000, 1, 0)
	}
	if err == nil {
		t.Fatal("per-trader event cap not enforced")
	}
	s.maybeBatch()
	if _, err := s.place(a, h(200), 0, 50_000_000_000, 1, 0); err != nil {
		t.Fatal("cap must reset after a batch:", err)
	}
}

func TestCloseOddLotsToZero(t *testing.T) {
	for _, lot := range []int64{1, 1234, 99_999, 100_001} {
		s := mk()
		mm, tk := acct(s, 1, 1_000_000_000_000), acct(s, 2, 100_000_000_000)
		s.place(mm, h(1), 1, 60_000_000_000, 1_000_000_000, 0) // ask liquidity
		s.place(tk, h(2), 0, 60_010_000_000, lot, 1)           // open the odd lot
		if s.Accounts[tk].Pos != lot {
			t.Fatalf("lot %d: opened %d", lot, s.Accounts[tk].Pos)
		}
		s.place(mm, h(3), 0, 59_990_000_000, 1_000_000_000, 0) // bid liquidity
		if _, err := s.place(tk, h(4), 1, 59_000_000_000, s.Accounts[tk].Pos, 1); err != nil {
			t.Fatalf("lot %d: close rejected: %v", lot, err)
		}
		if s.Accounts[tk].Pos != 0 {
			t.Fatalf("lot %d: position after close %d", lot, s.Accounts[tk].Pos)
		}
	}
}
