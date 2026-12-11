// Liquidation engine. Isolated margin: a position is liquidated when equity <= mmrBp/10000 x notional at the index price.
// Execution: cancel the account's resting orders, IOC-market the whole position into the book, then the insurance account takes
// any remainder at the bankruptcy price (equity = 0). A penalty (liqFeeBp of the original notional, capped by remaining equity)
// goes to the insurance account; a negative balance is topped up from the insurance balance, any shortfall is recorded in SocLoss.
package main

import "math/big"

const (
	mmrBp    = 500 // maintenance margin rate, 5%: half of the 10% initial margin (frontend liq.js reads it from /api/config)
	liqFeeBp = 50  // liquidation penalty, 0.5% of notional
)

// liquidatable: equity <= mmr x notional, in exact integer arithmetic.
func liquidatable(a *Account, idx int64) bool {
	if a.Pos == 0 {
		return false
	}
	eq := new(big.Int).Add(big.NewInt(a.Balance), big.NewInt(upnl(a.Pos, a.Entry, idx)))
	lhs := eq.Mul(eq, big.NewInt(10000))
	return lhs.Cmp(new(big.Int).Mul(big.NewInt(notional(a.Pos, idx)), big.NewInt(mmrBp))) <= 0
}

// scanLiq runs after every index price update and every order; liquidations can only zero positions, so the loop ends.
func (s *State) scanLiq() {
	if s.liquidating || s.IndexPx == 0 || !s.Configured {
		return
	}
	s.liquidating = true
	defer func() { s.liquidating = false }()
	for pass := 0; pass <= len(s.Accounts); pass++ {
		found := false
		for _, t := range s.sortedAddrs() {
			if a := s.Accounts[t]; t != s.Insurance && liquidatable(a, s.IndexPx) {
				s.liquidate(t, a)
				found = true
			}
		}
		if !found {
			return
		}
	}
}

func (s *State) liquidate(t Addr, a *Account) {
	idx, pos0 := s.IndexPx, a.Pos
	for _, bk := range []*[]Resting{&s.Bids, &s.Asks} {
		keep := (*bk)[:0]
		for _, r := range *bk {
			if r.Trader == t {
				s.emit(t, M{"type": "cancel", "orderHash": hx(r.Hash[:]), "seq": s.Seq, "ts": now(), "ok": true, "reason": "liquidation"})
			} else {
				keep = append(keep, r)
			}
		}
		*bk = keep
	}
	side, px := uint8(1), int64(1) // long: IOC sell at any price
	if pos0 < 0 {
		side, px = 0, maxVal
	}
	s.lqSize, s.lqVal = 0, new(big.Int)
	s.place(t, keccak([]byte("liquidation"), t[:], wordU(s.Seq+1)), side, px, abs(pos0), 1)
	bookSize := s.lqSize
	ins := s.account(s.Insurance)
	var insSize int64
	if rem := a.Pos; rem != 0 { // book too thin: the insurance account takes the rest at the bankruptcy price
		pb := a.Entry - mulDiv(a.Balance, e8, rem)
		pb = min64(max64(pb, 1), maxVal)
		insSize = abs(rem)
		a.Pos, a.Entry, a.Balance = apply(a, side, insSize, pb)
		ins.Pos, ins.Entry, ins.Balance = apply(ins, 1-side, insSize, pb)
		s.lqSize += insSize
		s.lqVal.Add(s.lqVal, new(big.Int).Mul(big.NewInt(insSize), big.NewInt(pb)))
	}
	pen := mulDiv(notional(pos0, idx), liqFeeBp, 10000)
	pen = min64(pen, max64(a.Balance, 0))
	a.Balance -= pen
	ins.Balance += pen
	var cover, soc int64
	if a.Balance < 0 {
		deficit := -a.Balance
		cover = min64(deficit, max64(ins.Balance, 0))
		ins.Balance -= cover
		soc = deficit - cover
		s.SocLoss += soc
		a.Balance = 0
	}
	a.Dirty, ins.Dirty, s.Dirty = true, true, true
	avg := int64(0)
	if s.lqSize > 0 {
		avg = new(big.Int).Quo(s.lqVal, big.NewInt(s.lqSize)).Int64()
	}
	s.Seq++
	s.emit(t, M{"type": "liquidation", "seq": s.Seq, "ts": now(), "pos": i2s(pos0), "avgPrice": i2s(avg),
		"book": i2s(bookSize), "insSize": i2s(insSize), "penalty": i2s(pen), "insCover": i2s(cover), "socLoss": i2s(soc),
		"index": i2s(idx)})
}

func (s *State) insBalance() int64 {
	if a := s.Accounts[s.Insurance]; a != nil {
		return a.Balance
	}
	return 0
}
