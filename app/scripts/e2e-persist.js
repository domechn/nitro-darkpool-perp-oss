#!/usr/bin/env node
// Restart check for state persistence. PHASE=before builds state (deposit, resting GTC, odd-lot position, revoked session, paid withdrawal),
// PHASE=window queues one more withdrawal, PHASE=after (run after an enclave/host/instance restart) compares everything.
// env: HOST_URL RPC_URL USER_KEY STATE_FILE [FAUCET=1 for the live faucet instead of MockUSDT.mint]
import fs from "node:fs";
import { ethers } from "ethers";
import { Session, authorizeSession, buildEnvelope } from "../client/darkpool.js";

const e = process.env, HOST = e.HOST_URL || "http://127.0.0.1:8080", PHASE = e.PHASE, FILE = e.STATE_FILE || "/tmp/e2e-persist.json";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log("PASS", m);
const must = (c, m) => { if (!c) { console.error("FAIL", m); process.exit(1); } };
const waitFor = async (fn, what, ms = 120000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) must(false, "timeout: " + what); await sleep(1000); } };
const U = (n) => BigInt(n) * 1_000_000n;
const now = () => Math.floor(Date.now() / 1000);

const cfg = await (await fetch(`${HOST}/api/config`)).json();
const provider = new ethers.JsonRpcProvider(e.RPC_URL || cfg.rpcUrl, cfg.chainId, { staticNetwork: true });
const wallet = new ethers.NonceManager(new ethers.Wallet(e.USER_KEY, provider));
const addr = await wallet.getAddress();
const usdt = new ethers.Contract(cfg.usdt, ["function mint(address,uint256)", "function approve(address,uint256)", "function balanceOf(address) view returns (uint256)"], wallet);
const vault = new ethers.Contract(cfg.vault, ["function deposit(uint256)", "function stateRoot() view returns (bytes32)"], wallet);
const s = new Session(wallet, HOST, cfg);
const sub = (sess, au, kind, msg) => buildEnvelope(sess, s.dom, cfg.encPubkey, s.reply.pk, kind, msg, au).then(({ envelope }) => s._post("/api/submit", { envelope }));
const view = (a) => JSON.stringify({ balance: a.balance, pos: a.pos, entry: a.entry, orders: a.openOrders.map((o) => o.orderHash + ":" + o.size).sort() });
const synced = async () => { // live account equals the last committed batch, and that batch is the one on chain
  const a = await s.account();
  const c = a.committed;
  return c && c.balance === a.balance && c.pos === a.pos && c.entry === a.entry && (await vault.stateRoot()).toLowerCase() === c.root.toLowerCase() ? a : null;
};

if (PHASE === "before") {
  const base = BigInt((await s.account().catch(() => ({ balance: "0" }))).balance);
  if (e.FAUCET) await (await fetch(`${HOST}/api/faucet`, { method: "POST", body: JSON.stringify({ address: addr }) })).json();
  else await (await usdt.mint(addr, U(10000))).wait();
  await (await usdt.approve(cfg.vault, U(3000))).wait();
  await (await vault.deposit(U(3000))).wait();
  await waitFor(async () => { const a = await s.account(); return BigInt(a.balance) === base + U(3000) ? a : null; }, "deposit credited");
  const sess = ethers.Wallet.createRandom(), dead = ethers.Wallet.createRandom();
  const auth = await authorizeSession(wallet, s.dom, sess.address, now() + 3600), deadAuth = await authorizeSession(wallet, s.dom, dead.address, now() + 3600);
  s.useSession(sess, auth);
  await s.account();
  await sub(dead, deadAuth, "revoke", { trader: addr, session: dead.address, nonce: s.nextNonce() });
  let err = ""; try { await sub(dead, deadAuth, "query", { trader: addr, nonce: s.nextNonce() }); } catch (x) { err = x.message; }
  must(/session revoked/.test(err), "revoked session refused before restart: " + err);
  // a signed envelope that is accepted now (its nonce is below every state-changing nonce that follows) and must stay rejected after a restart
  const { envelope: oldEnv } = await buildEnvelope(sess, s.dom, cfg.encPubkey, s.reply.pk, "query", { trader: addr, nonce: s.nextNonce() }, auth);
  await s._post("/api/submit", { envelope: oldEnv });
  const idx = BigInt((await (await fetch(`${HOST}/api/index`)).json()).price);
  const gtc = await s.order({ side: 0, price: idx / 2n, size: 10_000_000 });
  const lot = 1234n;
  const o = await s.order({ side: 0, price: idx * 1005n / 1000n, size: lot, tif: 1 });
  await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "fill" && x.orderHash === o.orderHash)), "odd lot fill");
  const before = await usdt.balanceOf(addr);
  await s.withdraw(U(100));
  await waitFor(async () => (await usdt.balanceOf(addr)) - before === U(100), "withdrawal paid");
  const a = await waitFor(synced, "state committed on chain");
  fs.writeFileSync(FILE, JSON.stringify({ view: view(a), balance: a.balance, gtc: gtc.orderHash, oldEnv, dead: dead.privateKey, deadAuth, sess: sess.privateKey, auth, batch: a.committed.batchId, paidBase: (await usdt.balanceOf(addr)).toString() }));
  ok(`state built and committed in batch ${a.committed.batchId}: ${view(a)}`);
} else if (PHASE === "window") {
  const st = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const sess = new ethers.Wallet(st.sess);
  s.useSession(sess, st.auth);
  await s.withdraw(U(50)); // queued in the open batch window; a restart right after may lose it, the balance must then be the committed one
  st.window = true; fs.writeFileSync(FILE, JSON.stringify(st));
  ok("withdrawal 50 queued in the open window");
} else if (PHASE === "after") {
  const st = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const h = await (await fetch(`${HOST}/health`)).json();
  must(h.ok && h.keys === "ready" && !h.awaitingReset, "health after restart: " + JSON.stringify(h));
  const sess = new ethers.Wallet(st.sess), dead = new ethers.Wallet(st.dead);
  s.useSession(sess, st.auth);
  const a = await waitFor(async () => s.account(), "account after restart");
  const live = JSON.parse(view(a)), was = JSON.parse(st.view);
  if (st.window) {
    must(a.balance === was.balance || BigInt(a.balance) === BigInt(was.balance) - U(50), "balance is the committed one or the committed one minus the window withdrawal: " + a.balance);
  } else must(view(a) === st.view, `account state identical after restart\n  before ${st.view}\n  after  ${view(a)}`);
  must(JSON.stringify(live.orders) === JSON.stringify(was.orders) && live.pos === was.pos && live.entry === was.entry, "resting orders, position and entry price restored");
  ok(`account restored: ${view(a)}`);
  let err = ""; try { await s._post("/api/submit", { envelope: st.oldEnv }); } catch (x) { err = x.message; }
  must(/stale nonce/.test(err), "old signed envelope replay rejected: " + err);
  ok("replay of an old signed envelope: " + err);
  err = ""; try { await sub(dead, st.deadAuth, "query", { trader: addr, nonce: s.nextNonce() }); } catch (x) { err = x.message; }
  must(/session revoked/.test(err), "revoked session still refused: " + err);
  ok("revoked session still refused: " + err);
  // the restored book is live: cancel the resting GTC, then the first batch after the restart must settle on chain
  await s.cancel(st.gtc);
  await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "cancel" && x.orderHash === st.gtc && x.ok)), "cancel of the restored GTC order");
  ok("restored resting order cancelled (it was in the book)");
  const fin = await waitFor(async () => { const x = await synced(); return x && Number(x.committed.batchId) > Number(st.batch) ? x : null; }, "first batch after restart settled on chain");
  ok(`first batch after restart settled: batch ${fin.committed.batchId} root ${fin.committed.root.slice(0, 18)}...`);
}
console.log("E2E PERSIST", PHASE, "OK");
