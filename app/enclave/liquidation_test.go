package main

import (
	"encoding/base64"
	"encoding/json"
	"strconv"
	"testing"
)

const (
	btc  = 100_000_000   // 1 BTC
	usd  = 1_000_000     // 1 USDT / 1 USD price unit
	fund = 100_000 * usd // insurance fund
	px60 = 60_000 * usd  // 60,000 USD per BTC
	tol  = 20            // rounding drift allowed in the conservation check, micro-USDT
)

func liqEnv(ins int64) (*State, Addr) {
	s := mkMS()
	s.Insurance = addrOf(0xEE)
	s.account(s.Insurance).Balance = ins
	return s, s.Insurance
}

// total equity of all accounts (balance + uPnL at the index), insurance included: equals deposits while nothing is lost
func total(s *State) (n int64) {
	for _, a := range s.Accounts {
		n += a.Balance + upnl(a.Pos, a.Entry, s.IndexPx)
	}
	return
}

func conserved(t *testing.T, s *State, deposited int64) {
	t.Helper()
	if d := total(s) - s.SocLoss - deposited; d < -tol || d > tol {
		t.Fatalf("not conserved: balances %d socLoss %d deposited %d drift %d", total(s), s.SocLoss, deposited, d)
	}
}

func lastLiq(t *testing.T, s *State, a Addr) M {
	t.Helper()
	for i := len(s.Events[a]) - 1; i >= 0; i-- {
		if s.Events[a][i]["type"] == "liquidation" {
			return s.Events[a][i]
		}
	}
	t.Fatal("no liquidation event")
	return nil
}

func setPx(t *testing.T, s *State, px int64) {
	t.Helper()
	if _, err := s.setPrice(M{"price": strconv.FormatInt(px, 10)}); err != nil {
		t.Fatal(err)
	}
}

func TestLiquidatableBoundary(t *testing.T) {
	// long 1 BTC @ 60000, index 57000: eq = bal - 3000, 5% of notional = 2850
	long := &Account{Balance: 5850 * usd, Pos: btc, Entry: px60}
	if !liquidatable(long, 57_000*usd) {
		t.Fatal("long exactly at MMR must liquidate")
	}
	long.Balance++
	if liquidatable(long, 57_000*usd) {
		t.Fatal("long just above MMR must not liquidate")
	}
	short := &Account{Balance: 6150 * usd, Pos: -btc, Entry: px60}
	if !liquidatable(short, 63_000*usd) {
		t.Fatal("short exactly at MMR must liquidate")
	}
	short.Balance++
	if liquidatable(short, 63_000*usd) {
		t.Fatal("short just above MMR must not liquidate")
	}
	if liquidatable(&Account{}, px60) {
		t.Fatal("flat account")
	}
}

// open a 10x position through the book: mm sells to the trader (long) or buys from it (short)
func openPos(s *State, long bool, bal int64) (tr, mm Addr) {
	tr, mm = acct(s, 1, bal), acct(s, 2, 1_000_000*usd)
	if long {
		s.place(mm, h(1), 1, px60, btc, 0)
		s.place(tr, h(2), 0, px60, btc, 1)
	} else {
		s.place(mm, h(1), 0, px60, btc, 0)
		s.place(tr, h(2), 1, px60, btc, 1)
	}
	return
}

func TestLiquidateLongAgainstBook(t *testing.T) {
	s, ins := liqEnv(fund)
	tr, mm := openPos(s, true, 6000*usd)
	dep := total(s)
	// a bid at 56,500 sits in the book; index falls to 56,800 (below the 56,842.1 trigger)
	bid := acct(s, 3, 1_000_000*usd)
	dep += 1_000_000 * usd
	s.place(bid, h(3), 0, 56_500*usd, btc, 0)
	setPx(t, s, 56_900*usd)
	if s.Accounts[tr].Pos == 0 {
		t.Fatal("liquidated above the trigger price")
	}
	setPx(t, s, 56_800*usd)
	a := s.Accounts[tr]
	if a.Pos != 0 {
		t.Fatalf("pos after liquidation %d", a.Pos)
	}
	// sold 1 BTC at 56,500: balance 6000-3500 = 2500, penalty 0.5% x 56,800 = 284
	if a.Balance != 2500*usd-284*usd {
		t.Fatalf("balance %d", a.Balance)
	}
	if s.Accounts[ins].Balance != fund+284*usd || s.Accounts[ins].Pos != 0 {
		t.Fatalf("insurance %+v", s.Accounts[ins])
	}
	if s.Accounts[bid].Pos != btc || s.Accounts[mm].Pos != -btc {
		t.Fatal("counterparties")
	}
	ev := lastLiq(t, s, tr)
	if ev["pos"] != i2s(btc) || ev["avgPrice"] != i2s(56_500*usd) || ev["penalty"] != i2s(284*usd) || ev["insCover"] != "0" || ev["index"] != i2s(56_800*usd) || ev["book"] != i2s(btc) {
		t.Fatalf("event %v", ev)
	}
	conserved(t, s, dep)
}

func TestLiquidateShortInsuranceTakesRemainder(t *testing.T) {
	s, ins := liqEnv(fund)
	tr, _ := openPos(s, false, 6000*usd)
	dep := total(s)
	// empty book: insurance takes the whole short at the bankruptcy price. Short wipes out at 60000+6000 = 66000
	setPx(t, s, 63_500*usd) // trigger is 6000+60000... (6000)/(1.05)+... = 62,857.14; 63,500 is past it
	a := s.Accounts[tr]
	if a.Pos != 0 || a.Balance != 0 {
		t.Fatalf("account %+v", a)
	}
	// bankruptcy price of the short: entry + bal/size = 66,000; insurance now short... no: insurance takes the short
	if i := s.Accounts[ins]; i.Pos != -btc || i.Entry != 66_000*usd || i.Balance != fund {
		t.Fatalf("insurance %+v", i)
	}
	ev := lastLiq(t, s, tr)
	if ev["insSize"] != i2s(btc) || ev["book"] != "0" || ev["penalty"] != "0" || ev["avgPrice"] != i2s(66_000*usd) {
		t.Fatalf("event %v", ev)
	}
	conserved(t, s, dep)
}

func TestGapThroughBankruptcyInsuranceCovers(t *testing.T) {
	s, ins := liqEnv(fund)
	tr, _ := openPos(s, true, 6000*usd)
	dep := total(s)
	bid := acct(s, 3, 1_000_000*usd)
	dep += 1_000_000 * usd
	s.place(bid, h(3), 0, 50_000*usd, btc, 0) // sells at 50,000: loss 10,000 vs 6,000 margin
	setPx(t, s, 52_000*usd)
	a := s.Accounts[tr]
	if a.Pos != 0 || a.Balance != 0 {
		t.Fatalf("account %+v", a)
	}
	ev := lastLiq(t, s, tr)
	if ev["insCover"] != i2s(4000*usd) || ev["socLoss"] != "0" || s.Accounts[ins].Balance != fund-4000*usd || s.SocLoss != 0 {
		t.Fatalf("event %v ins %d", ev, s.Accounts[ins].Balance)
	}
	conserved(t, s, dep)
}

func TestGapInsuranceExhaustedSocializes(t *testing.T) {
	s, ins := liqEnv(1000 * usd)
	tr, _ := openPos(s, true, 6000*usd)
	dep := total(s)
	bid := acct(s, 3, 1_000_000*usd)
	dep += 1_000_000 * usd
	s.place(bid, h(3), 0, 50_000*usd, btc, 0)
	setPx(t, s, 52_000*usd)
	ev := lastLiq(t, s, tr)
	if s.Accounts[ins].Balance != 0 || ev["insCover"] != i2s(1000*usd) || ev["socLoss"] != i2s(3000*usd) || s.SocLoss != 3000*usd || s.Accounts[tr].Balance != 0 {
		t.Fatalf("event %v soc %d", ev, s.SocLoss)
	}
	conserved(t, s, dep)
}

func TestLiquidationCancelsRestingOrdersAndSkipsInsurance(t *testing.T) {
	s, ins := liqEnv(fund)
	tr, _ := openPos(s, true, 6000*usd)
	s.place(tr, h(9), 1, 70_000*usd, btc/10, 0) // resting reduce-only-ish ask
	setPx(t, s, 56_000*usd)
	for _, r := range append(append([]Resting{}, s.Bids...), s.Asks...) {
		if r.Trader == tr {
			t.Fatal("resting order survived liquidation")
		}
	}
	if _, err := s.place(ins, h(8), 0, px60, btc, 0); err == nil {
		t.Fatal("insurance account must not trade")
	}
	// the insurance account holds a position now and must not be liquidated itself
	setPx(t, s, 40_000*usd)
	if s.Accounts[ins].Balance < 0 {
		t.Fatal("insurance balance negative")
	}
}

func TestLiquidationAfterFillOfReducedPosition(t *testing.T) {
	// a taker that is already under MMR after the fill is liquidated in the same call (scan after place)
	s, _ := liqEnv(fund)
	tr, _ := openPos(s, true, 6000*usd)
	s.IndexPx = 56_000 * usd // moved without a scan (host feed not yet applied)
	other := acct(s, 4, 1000*usd)
	s.place(other, h(5), 0, 1*usd, 1, 1) // any order triggers the scan
	if s.Accounts[tr].Pos != 0 {
		t.Fatal("not liquidated by the post-order scan")
	}
}

// snapshot body as written before liquidation existed (no insurance, no socLoss)
type oldSnapshot struct {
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
}

func TestRestoreOldFormatSnapshot(t *testing.T) {
	s, rec := snapScenario(t)
	sn := s.toSnapshot()
	old := oldSnapshot{sn.V, sn.ChainID, sn.Vault, sn.NextBatch, sn.PrevRoot, sn.DepProc, sn.Seq, sn.Accounts, sn.Bids, sn.Asks, sn.PendingWd, sn.Mailbox}
	body, _ := json.Marshal(old)
	if json.Valid(body) && (string(body) == "" || contains(string(body), "insurance") || contains(string(body), "socLoss")) {
		t.Fatal("old fixture must not carry the new fields")
	}
	id, _ := strconv.ParseUint(rec["batchId"].(string), 10, 64)
	root := mustB32(t, rec["newRoot"].(string))
	raw, err := s.sealBody(body, id, root)
	if err != nil {
		t.Fatal(err)
	}
	r := fresh()
	p := params(r, rec, base64.StdEncoding.EncodeToString(raw))
	e := addrOf(0xEE)
	p["insurance"] = hx(e[:])
	if _, err := r.restore(p); err != nil {
		t.Fatal(err)
	}
	if r.Insurance != addrOf(0xEE) || r.SocLoss != 0 || len(r.Accounts) != len(s.Accounts) || len(r.Bids)+len(r.Asks) != len(s.Bids)+len(s.Asks) {
		t.Fatalf("restored %+v", r.Insurance)
	}
	// restored enclave can liquidate: the position from snapScenario (60k entry, 5.8k margin ...)
	r.IndexPx = px60
	setPx(t, r, 1*usd)
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestSnapshotRoundTripAfterLiquidation(t *testing.T) {
	s, ins := liqEnv(fund)
	tr, _ := openPos(s, true, 6000*usd)
	bid := acct(s, 3, 1_000_000*usd)
	s.place(bid, h(3), 0, 50_000*usd, btc, 0)
	setPx(t, s, 52_000*usd)
	rec := s.maybeBatch()
	if rec == nil {
		t.Fatal("no batch")
	}
	r := fresh()
	p := params(r, rec, rec["snapshot"].(string))
	if _, err := r.restore(p); err != nil {
		t.Fatal(err)
	}
	if r.Insurance != ins || r.Accounts[ins].Balance != s.Accounts[ins].Balance || r.Accounts[tr].Pos != 0 || r.SocLoss != s.SocLoss {
		t.Fatal("liquidation state lost in the round trip")
	}
	x := addrOf(0x11)
	p["insurance"] = hx(x[:]) // a different insurance address than the one sealed in the snapshot
	if _, err := fresh().restore(p); err == nil {
		t.Fatal("insurance mismatch must be rejected")
	}
}

func TestLiquidationEventFits(t *testing.T) {
	big, px := "-1152921504606846976", "1125899906842624" // 2^60 money / 2^50 price and size bounds
	p := M{"type": "liquidation", "seq": uint64(1) << 63, "ts": now(), "pos": px, "avgPrice": px, "book": px, "insSize": px, "penalty": big, "insCover": big, "socLoss": big, "index": px}
	if n := len(jsonStr(M{"batchId": "18446744073709551615", "i": 4294967295, "ev": p})); n > evPtLen {
		t.Fatalf("liquidation event %d > %d", n, evPtLen)
	}
}
