// Run: node app/scripts/test/liq-price.test.js
const assert = require("node:assert/strict");
const { liqPrice, afterFill, setMmr } = require("../../frontend/liq.js");
const U = 1e6, B = 1e8, near = (a, b) => assert.ok(Math.abs(a - b) < 1, `${a} != ${b}`);

// long 1 BTC @ 60000, balance 6000 (10x): (60000 - 6000) / 0.95 = 56842.105...
near(liqPrice(6000 * U, 1 * B, 60000 * U), 56842.105263 * U);
// short 1 BTC @ 60000, balance 6000: (6000 + 60000) / 1.05 = 62857.142...
near(liqPrice(6000 * U, -1 * B, 60000 * U), 62857.142857 * U);
// 0.5 BTC long @ 50000, balance 2500: (25000 - 2500) / (0.5 * 0.95) = 47368.42...
near(liqPrice(2500 * U, 0.5 * B, 50000 * U), 47368.421053 * U);
// strings from the enclave JSON work too
near(liqPrice("6000000000", "100000000", "60000000000"), 56842.105263 * U);
// zero position
assert.equal(liqPrice(6000 * U, 0, 0), null);
// long with balance >= cost: cannot be liquidated
assert.equal(liqPrice(1000 * U, 0.01 * B, 60000 * U), null);
// property: at P_liq equity equals MMR * notional
for (const [bal, pos, ent] of [[6000, 1, 60000], [6000, -1, 60000], [300, 0.1, 61000], [300, -0.1, 61000]]) {
  const p = liqPrice(bal * U, pos * B, ent * U) / U, eq = bal + pos * (p - ent);
  near(eq * 1e3, 0.05 * Math.abs(pos) * p * 1e3);
}

// afterFill mirrors enclave apply(): open, add (weighted entry), reduce (realize PnL), flip
const a0 = { balance: "6000000000", pos: "0", entry: "0" };
let n = afterFill(a0, 0, 1e8, 60000e6);
assert.deepEqual(n, { pos: 100000000n, entry: 60000000000n, balance: 6000000000n });
n = afterFill({ balance: "6000000000", pos: "100000000", entry: "60000000000" }, 0, 1e8, 62000e6);
assert.equal(n.pos, 200000000n); assert.equal(n.entry, 61000000000n);
n = afterFill({ balance: "6000000000", pos: "100000000", entry: "60000000000" }, 1, 0.4e8, 61000e6); // +400 USDT
assert.equal(n.pos, 60000000n); assert.equal(n.balance, 6400000000n); assert.equal(n.entry, 60000000000n);
n = afterFill({ balance: "6000000000", pos: "100000000", entry: "60000000000" }, 1, 1.5e8, 59000e6); // -1000 realized, flips short 0.5
assert.equal(n.pos, -50000000n); assert.equal(n.entry, 59000000000n); assert.equal(n.balance, 5000000000n);

// MMR comes from the enclave via /api/config
setMmr(1000); // 10%: (60000 - 6000) / 0.9
near(liqPrice(6000 * U, 1 * B, 60000 * U), 60000 * U);
setMmr(500);
near(liqPrice(6000 * U, 1 * B, 60000 * U), 56842.105263 * U);
console.log("liq-price tests passed");
