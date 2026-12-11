// Liquidation price. The enclave liquidates a position when equity <= MMR * notional at the index price; this is the same formula.
// Isolated margin: equity E(P) = balance + pos * (P - entry); liquidated when E(P) <= MMR * |pos| * P.
// Units as in the enclave: balance USDT e6, pos BTC e8, entry/price USD e6 per BTC. Result is e6, or null.
let LIQ_MMR = 0.05; // maintenance margin rate: half of the 10% initial margin (1 / maxLev); app.js overwrites it from /api/config (mmrBp)
function setMmr(bp) { LIQ_MMR = bp / 10000; }

function liqPrice(balance, pos, entry, mmr = LIQ_MMR) {
  const b = Number(balance) * 1e8, p = Number(pos), e = Number(entry);
  if (!p) return null;
  const px = p > 0 ? (p * e - b) / (p * (1 - mmr)) : (b + -p * e) / (-p * (1 + mmr));
  return px > 0 && Number.isFinite(px) ? px : null;
}

// Position after a fill, same rules as enclave engine.go apply(). BigInt division truncates toward zero like Go.
function afterFill(acct, side, size, px) {
  let pos = BigInt(acct.pos), entry = BigInt(acct.entry), bal = BigInt(acct.balance);
  const signed = side === 1 ? -BigInt(size) : BigInt(size), abs = (x) => (x < 0n ? -x : x), E8 = 100000000n;
  px = BigInt(px); size = BigInt(size);
  if (pos === 0n || (pos > 0n) === (signed > 0n)) {
    const np = pos + signed;
    entry = (abs(pos) * entry + size * px) / abs(np); pos = np;
  } else {
    const closing = size < abs(pos) ? size : abs(pos);
    bal += ((pos > 0n ? closing : -closing) * (px - entry)) / E8;
    const np = pos + signed;
    if (np === 0n) entry = 0n; else if ((np > 0n) !== (pos > 0n)) entry = px;
    pos = np;
  }
  return { pos, entry, balance: bal };
}

if (typeof module !== "undefined") module.exports = { setMmr, liqPrice, afterFill };
