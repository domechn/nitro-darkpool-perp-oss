#!/usr/bin/env node
// Local liquidation e2e. Needs a host with INDEX_MODE=fixed + INDEX_FILE (the script moves the index price) and INSURANCE_ADDRESS = the owner key.
// env: HOST_URL RPC_URL INDEX_FILE OWNER_KEY LONG_KEY SHORT_KEY MAKER_KEY GAP_KEY
// Fresh book and fresh accounts are assumed (no market maker running). Every step asserts.
import fs from "node:fs";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { Session, openMyEvents, parseBlob } from "../client/darkpool.js";

const { liqPrice, setMmr } = createRequire(import.meta.url)("../frontend/liq.js");
const e = process.env, HOST = e.HOST_URL || "http://127.0.0.1:8080";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log("PASS", m);
const must = (c, m) => { if (!c) { console.error("FAIL", m); process.exit(1); } };
const waitFor = async (fn, what, ms = 90000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) must(false, "timeout: " + what); await sleep(700); } };
const U = (n) => BigInt(Math.round(n * 1e6)), BTC = 100_000_000n, fmt = (v) => (Number(v) / 1e6).toFixed(6);

const cfg = await (await fetch(`${HOST}/api/config`)).json();
must(cfg.mmrBp === 500, "config exposes mmrBp=500: " + cfg.mmrBp);
setMmr(cfg.mmrBp);
const provider = new ethers.JsonRpcProvider(e.RPC_URL, cfg.chainId, { staticNetwork: true });
const usdt = (w) => new ethers.Contract(cfg.usdt, ["function mint(address,uint256)", "function approve(address,uint256)", "function balanceOf(address) view returns (uint256)"], w);
const vaultC = (w) => new ethers.Contract(cfg.vault, ["function deposit(uint256)", "function settleBatch(uint256,bytes32,bytes32,uint256,(address user,uint256 amount)[],bytes,bytes)"], w);
const mk = (key) => { const w = new ethers.NonceManager(new ethers.Wallet(key, provider)); return { w, addr: new ethers.Wallet(key).address, s: new Session(w, HOST, cfg) }; };
const owner = mk(e.OWNER_KEY), L = mk(e.LONG_KEY), S = mk(e.SHORT_KEY), M = mk(e.MAKER_KEY), G = mk(e.GAP_KEY);
const all = [owner, L, S, M, G];
must(owner.addr.toLowerCase() === cfg.insurance.toLowerCase(), `insurance account is the owner: ${cfg.insurance}`);

async function deposit(p, amt) {
  await (await usdt(p.w).mint(p.addr, U(amt))).wait();
  await (await usdt(p.w).approve(cfg.vault, U(amt))).wait();
  await (await vaultC(p.w).deposit(U(amt))).wait();
}
const dep = { owner: 100_000, L: 6000, S: 6000, M: 100_000, G: 6000 };
await deposit(owner, dep.owner); await deposit(L, dep.L); await deposit(S, dep.S); await deposit(M, dep.M); await deposit(G, dep.G);
const total = U(Object.values(dep).reduce((a, b) => a + b, 0));
const acct = async (p) => p.s.account();
await waitFor(async () => { const as = await Promise.all(all.map(acct)); return as.every((a, i) => BigInt(a.balance) === U(Object.values(dep)[i])) ? as : null; }, "deposits credited");
ok(`deposits credited, insurance fund = ${dep.owner} USDT (owner deposit)`);

const setIndex = async (px) => {
  fs.writeFileSync(e.INDEX_FILE, String(px));
  const want = BigInt(Math.round(px * 100)) * 10000n;
  await waitFor(async () => BigInt((await (await fetch(`${HOST}/api/index`)).json()).price) === want, `index ${px}`);
};
const fillOf = async (p, o) => waitFor(async () => (await p.s.poll(), p.s.events.find((x) => x.type === "fill" && x.orderHash === o.orderHash)), "fill");
const equitySum = async () => (await Promise.all(all.map(acct))).reduce((n, a) => n + BigInt(a.equity), 0n);
const conserved = async (what) => {
  const d = (await equitySum()) - total;
  must(d >= -20n && d <= 20n, `${what}: sum of equity (balance + uPnL) of all accounts incl. insurance == deposits (drift ${d} micro-USDT)`);
  ok(`${what}: conservation holds (drift ${d} micro-USDT, total ${fmt(total)})`);
};
const liqEvent = async (p) => waitFor(async () => (await p.s.poll(), p.s.events.find((x) => x.type === "liquidation")), "liquidation receipt");
const notLiquidated = async (p, what) => { const a = await acct(p); must(BigInt(a.pos) !== 0n, what + ": still open"); ok(what + ": position still open"); };

await setIndex(60000);
const px60 = U(60000);

// ---- A: long 10x, enough bids in the book, exact trigger boundary against the frontend formula ----
let o = await M.s.order({ side: 1, price: px60, size: BTC }); // ask 1 BTC @ 60000
o = await L.s.order({ side: 0, price: px60, size: BTC, tif: 1 });
await fillOf(L, o);
let a = await acct(L);
must(a.pos === "100000000" && a.entry === String(px60), "long opened 1 BTC @ 60000 with 10x");
const lpA = liqPrice(a.balance, a.pos, a.entry); // 56842.105263
ok(`frontend liquidation price for the long: ${(lpA / 1e6).toFixed(6)}`);
await M.s.order({ side: 0, price: U(56500), size: BTC }); // bid 1 BTC @ 56500
await setIndex(56842.11); // above the trigger by 0.004737
await notLiquidated(L, "long at index 56842.11 (just above the displayed liquidation price)");
await setIndex(56842.10); // below it
a = await waitFor(async () => { const x = await acct(L); return x.pos === "0" ? x : null; }, "long liquidated");
const evA = await liqEvent(L);
must(evA.pos === "100000000" && evA.avgPrice === String(U(56500)) && evA.index === String(U(56842.10)) && evA.insSize === "0" && evA.insCover === "0", "liquidation receipt A: " + JSON.stringify(evA));
const penA = (BigInt(U(56842.10)) * 50n) / 10000n;
must(BigInt(evA.penalty) === penA && BigInt(a.balance) === U(6000 - 3500) - penA, `long: balance ${a.balance} = 6000 - 3500 loss - penalty ${evA.penalty}`);
ok(`A liquidation: long closed 1 BTC @ 56500 into the book, penalty ${fmt(evA.penalty)}, balance ${fmt(a.balance)} (never negative)`);
await conserved("A");
const insA = BigInt((await acct(owner)).balance);
must(insA === U(100_000) + penA, `insurance balance = fund + penalty (${insA})`);

// ---- B: short 10x, empty book: the insurance account takes the position at the bankruptcy price ----
await setIndex(60000);
await M.s.order({ side: 0, price: px60, size: BTC }); // bid 1 BTC @ 60000
o = await S.s.order({ side: 1, price: px60, size: BTC, tif: 1 });
await fillOf(S, o);
a = await acct(S);
const lpB = liqPrice(a.balance, a.pos, a.entry); // 62857.142857
ok(`frontend liquidation price for the short: ${(lpB / 1e6).toFixed(6)}`);
await setIndex(62857.14);
await notLiquidated(S, "short at index 62857.14 (just below the displayed liquidation price)");
await setIndex(62857.15);
a = await waitFor(async () => { const x = await acct(S); return x.pos === "0" ? x : null; }, "short liquidated");
const evB = await liqEvent(S);
must(evB.insSize === "100000000" && evB.avgPrice === String(U(66000)) && evB.penalty === "0" && a.balance === "0", "liquidation receipt B: " + JSON.stringify(evB));
const insB = await acct(owner);
must(insB.pos === "-100000000" && insB.entry === String(U(66000)) && insB.balance === String(insA), "insurance short 1 BTC @ 66000 (bankruptcy price)");
ok("B liquidation: no liquidity, insurance took the short at the bankruptcy price 66000, user balance 0");
await conserved("B");

// ---- C: price gap through the bankruptcy price: the insurance fund pays the deficit ----
await setIndex(60000);
await M.s.order({ side: 1, price: px60, size: BTC });
o = await G.s.order({ side: 0, price: px60, size: BTC, tif: 1 });
await fillOf(G, o);
await M.s.order({ side: 0, price: U(50000), size: BTC }); // the only liquidity left is a bid far below
const insBefore = BigInt((await acct(owner)).balance);
await setIndex(52000);
a = await waitFor(async () => { const x = await acct(G); return x.pos === "0" ? x : null; }, "gap long liquidated");
const evC = await liqEvent(G);
must(evC.avgPrice === String(U(50000)) && evC.insCover === String(U(4000)) && evC.socLoss === "0" && a.balance === "0", "liquidation receipt C: " + JSON.stringify(evC));
must(BigInt((await acct(owner)).balance) === insBefore - U(4000), "insurance balance fell by the 4000 deficit");
ok("C liquidation: sold 1 BTC @ 50000 (loss 10000 vs 6000 margin), insurance covered 4000, user balance 0");
await conserved("C");

// ---- the three receipts are on chain, encrypted in settleBatch calldata ----
const seen = new Map();
await waitFor(async () => {
  const { batches } = await (await fetch(`${HOST}/api/batches`)).json();
  for (const b of batches) {
    if (!b.tx) continue;
    const tx = await provider.getTransaction(b.tx);
    const blob = ethers.getBytes(vaultC(provider).interface.decodeFunctionData("settleBatch", tx.data)[5]);
    const pb = parseBlob(blob);
    for (const [name, p] of [["A long", L], ["B short", S], ["C gap", G]]) {
      const ev = openMyEvents(pb, p.s.reply.sk, cfg.encPubkey, b.batchId).map((x) => x.ev).find((x) => x.type === "liquidation");
      if (ev) seen.set(name, { batch: b.batchId, tx: b.tx, ev });
    }
  }
  return seen.size === 3;
}, "liquidation events in settleBatch calldata", 120000);
for (const [name, r] of seen) ok(`on chain: ${name} liquidation in batch ${r.batch} tx ${r.tx}: ${JSON.stringify(r.ev)}`);
await setIndex(60000);
console.log("E2E LIQUIDATION OK");
