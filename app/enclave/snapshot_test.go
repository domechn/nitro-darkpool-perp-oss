package main

import (
	"encoding/base64"
	"encoding/json"
	"math/big"
	"strings"
	"testing"
)

func mkMS() *State {
	s := mk()
	if err := s.setKeys(make([]byte, 32)); err != nil {
		panic(err)
	}
	return s
}

// trading state with a resting order, a position, a nonce, a revoked session and a settled-but-unpaid withdrawal, then one batch
func snapScenario(t *testing.T) (*State, M) {
	s := mkMS()
	m, tk := acct(s, 1, 100_000_000_000), acct(s, 2, 100_000_000_000)
	s.place(m, h(1), 1, 60_000_000_000, 100_000_000, 0)
	s.place(tk, h(2), 0, 60_010_000_000, 50_000_000, 1)
	s.Accounts[tk].LastNonce = big.NewInt(777)
	s.Accounts[tk].Revoked = map[Addr]bool{{9}: true}
	s.Mailbox[tk] = []string{"aa", "bb"}
	rec := s.maybeBatch()
	if rec == nil {
		t.Fatal("no batch")
	}
	return s, rec
}

func addrOf(n byte) (a Addr) {
	for i := range a {
		a[i] = n
	}
	return
}

func fresh() *State { s := mkMS(); s.Configured, s.ChainID = false, 0; return s }

func params(s *State, rec M, snap string) M {
	return M{"chain_id": "31337", "vault": hx(s.Vault[:]), "batch_id": rec["batchId"], "state_root": rec["newRoot"], "snapshot_b64": snap}
}

func TestSnapshotRoundTrip(t *testing.T) {
	s, rec := snapScenario(t)
	r := fresh()
	if _, err := r.restore(params(s, rec, rec["snapshot"].(string))); err != nil {
		t.Fatal(err)
	}
	a, b := s.toSnapshot(), r.toSnapshot()
	b.Mailbox = a.Mailbox // restored mailboxes carry slack on purpose
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	if string(ja) != string(jb) {
		t.Fatalf("state differs:\n%s\n%s", ja, jb)
	}
	if len(r.Mailbox[addrOf(2)]) != len(s.Mailbox[addrOf(2)])+mailboxSlack {
		t.Fatal("mailbox slack")
	}
	// the restored enclave continues the chain: next batch chains onto the restored root and id
	tk := addrOf(2)
	r.IndexPx = s.IndexPx
	r.account(tk).Dirty, r.Dirty = true, true
	nb := r.maybeBatch()
	if nb["batchId"] != "1" || nb["prevRoot"] != rec["newRoot"] {
		t.Fatalf("next batch %v %v", nb["batchId"], nb["prevRoot"])
	}
	if r.Accounts[tk].LastNonce.Cmp(big.NewInt(777)) != 0 || !r.Accounts[tk].Revoked[Addr{9}] {
		t.Fatal("nonce or revoked list lost")
	}
}

func TestSnapshotRejects(t *testing.T) {
	s, rec := snapScenario(t)
	snap := rec["snapshot"].(string)
	try := func(name string, mut func(M)) {
		p := params(s, rec, snap)
		mut(p)
		if _, err := fresh().restore(p); err == nil {
			t.Fatal(name, ": accepted")
		}
	}
	try("wrong root", func(p M) { p["state_root"] = hx(make([]byte, 32)) })
	try("wrong batch", func(p M) { p["batch_id"] = "5" })
	try("wrong chain", func(p M) { p["chain_id"] = "1" })
	try("wrong vault", func(p M) { p["vault"] = hx(make([]byte, 20)) })
	raw, _ := base64.StdEncoding.DecodeString(snap)
	raw[len(raw)/2] ^= 1
	try("tampered", func(p M) { p["snapshot_b64"] = base64.StdEncoding.EncodeToString(raw) })
	// another enclave key cannot open it
	o := newState(true)
	if _, err := o.restore(params(s, rec, snap)); err == nil || !strings.Contains(err.Error(), "rejected") {
		t.Fatal("foreign key accepted")
	}
}

func TestOldSnapshotRejected(t *testing.T) {
	s, rec0 := snapScenario(t)
	old := rec0["snapshot"].(string)
	s.account(addrOf(2)).Dirty, s.Dirty = true, true
	rec1 := s.maybeBatch()
	// chain is at batch 1; the host hands over the batch 0 snapshot (rollback)
	if _, err := fresh().restore(params(s, rec1, old)); err == nil {
		t.Fatal("old snapshot accepted")
	}
	if _, err := fresh().restore(params(s, rec1, rec1["snapshot"].(string))); err != nil {
		t.Fatal(err)
	}
}
