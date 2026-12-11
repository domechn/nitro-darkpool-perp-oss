// Simulated market maker: posts hidden orders around the index through the same encrypted path as any user.
import { ethers } from "ethers";
import { Session } from "./lib/darkpool.js";

const env = process.env;
const HOST_URL = env.HOST_URL || "http://127.0.0.1:8080";
const MM_KEY = env.MM_KEY || "0x" + "ab".repeat(32); // anvil-only default; set MM_KEY on testnet
const REFRESH_MS = Number(env.MM_REFRESH_MS || 15000);
const REQUOTE_BP = BigInt(env.MM_REQUOTE_BP || 5); // every order and cancel goes on chain, so only requote when the index moved this much or after a fill
const DEPOSIT = BigInt(env.MM_DEPOSIT_USDT || 500000) * 1_000_000n;
const log = (...a) => console.log(new Date().toISOString(), "[mm]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// [offset in bp of index, size in 1e-8 BTC]
const LEVELS = [[3, 100_000_000], [8, 100_000_000], [30, 300_000_000], [45, 300_000_000]];
const MAX_POS = 2_000_000_000n; // 20 BTC

async function main() {
  let cfg;
  for (;;) { try { cfg = await (await fetch(HOST_URL + "/api/config")).json(); if (cfg.vault) break; } catch {} log("waiting for host"); await sleep(2000); }
  const provider = new ethers.JsonRpcProvider(env.RPC_URL || cfg.rpcUrl, Number(cfg.chainId), { staticNetwork: true });
  const wallet = new ethers.NonceManager(new ethers.Wallet(MM_KEY, provider));
  const s = new Session(wallet, HOST_URL, cfg);
  log("market maker", await wallet.getAddress());

  const usdt = new ethers.Contract(cfg.usdt, ["function mint(address,uint256)", "function approve(address,uint256)", "function balanceOf(address) view returns (uint256)"], wallet);
  const vault = new ethers.Contract(cfg.vault, ["function deposit(uint256)"], wallet);
  let acct = await s.account().catch(() => null);
  if (!acct || BigInt(acct.balance) < DEPOSIT / 2n) {
    while ((await usdt.balanceOf(await wallet.getAddress())) < DEPOSIT) await (await usdt.mint(await wallet.getAddress(), 100_000n * 1_000_000n)).wait(); // faucet cap 100k per call
    await (await usdt.approve(cfg.vault, DEPOSIT)).wait();
    await (await vault.deposit(DEPOSIT)).wait();
    log("deposited", DEPOSIT.toString());
    for (let i = 0; i < 60; i++) { acct = await s.account().catch(() => null); if (acct && BigInt(acct.balance) > 0n) break; await sleep(1000); }
  }
  log("account", acct && { balance: acct.balance, pos: acct.pos });

  let live = [];
  let pos = BigInt(acct?.pos || 0);
  let quotedAt = 0n, quotedPos = null;
  for (;;) {
    try {
      for (const ev of await s.poll()) if (ev.type === "fill") { pos = BigInt(ev.pos); log("filled", ev.role, ev.side === 0 ? "buy" : "sell", ev.size, "@", ev.price, "pos", ev.pos); }
      const { price } = await (await fetch(HOST_URL + "/api/index")).json();
      const idx0 = BigInt(price || 0);
      const moved = quotedAt === 0n || pos !== quotedPos || (idx0 > quotedAt ? idx0 - quotedAt : quotedAt - idx0) * 10000n >= quotedAt * REQUOTE_BP;
      if (price && moved) {
        const idx = idx0;
        quotedAt = idx; quotedPos = pos;
        const old = live;
        live = [];
        for (const [bp, size] of LEVELS) {
          const off = (idx * BigInt(bp)) / 10000n;
          if (pos < MAX_POS) live.push((await s.order({ side: 0, price: idx - off, size })).orderHash);
          if (pos > -MAX_POS) live.push((await s.order({ side: 1, price: idx + off, size })).orderHash);
        }
        for (const h of old) await s.cancel(h).catch(() => {}); // post new quotes first, then pull the old ones (no empty book)
      }
    } catch (e) { log("cycle error:", e.message); }
    await sleep(REFRESH_MS);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
