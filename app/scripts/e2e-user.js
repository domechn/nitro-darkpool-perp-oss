#!/usr/bin/env node
// Scripted user for the local e2e. Uses the same client lib as the frontend; every step asserts.
import crypto from "node:crypto";
import { ethers } from "ethers";
import { Session, authorizeSession, buildEnvelope, leafHash, verifyProof, verifySigned, eciesDecrypt, unhex, openMyEntry, openMyEvents, parseBlob, newKeypair } from "../client/darkpool.js";
import { verifyAttestation } from "./verify-attestation.js";

const e = process.env;
const HOST = e.HOST_URL || "http://127.0.0.1:8080";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (m) => console.log("PASS", m);
const must = (c, m) => { if (!c) { console.error("FAIL", m); process.exit(1); } };
const waitFor = async (fn, what, ms = 90000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) must(false, "timeout: " + what); await sleep(700); } };

const cfg = await (await fetch(`${HOST}/api/config`)).json();
const provider = new ethers.JsonRpcProvider(e.RPC_URL, cfg.chainId, { staticNetwork: true });
const wallet = new ethers.NonceManager(new ethers.Wallet(e.USER_KEY, provider));
const addr = await wallet.getAddress();
const usdt = new ethers.Contract(cfg.usdt, ["function mint(address,uint256)", "function approve(address,uint256)", "function balanceOf(address) view returns (uint256)"], wallet);
const vault = new ethers.Contract(cfg.vault, ["function deposit(uint256)", "function stateRoot() view returns (bytes32)", "function settleBatch(uint256,bytes32,bytes32,uint256,(address user,uint256 amount)[],bytes,bytes)", "event BatchSettled(uint256 indexed batchId, bytes32 prevRoot, bytes32 newRoot, bytes32 blobHash, uint256 depositsProcessed, uint256 withdrawals)"], wallet);
const s = new Session(wallet, HOST, cfg);
const U = (n) => BigInt(n) * 1_000_000n;

// 1. attestation
const nonce = crypto.randomBytes(16).toString("hex");
const att = await (await fetch(`${HOST}/api/attestation?nonce=${nonce}`)).json();
const v = await verifyAttestation({ docB64: att.doc_b64, nonceHex: nonce, expectSigner: att.signer_address, expectEnc: att.enc_pubkey_hex, allowMock: att.mock });
must(v.ok, "attestation: " + JSON.stringify(v.checks.filter((c) => !c.ok)));
must(att.signer_address.toLowerCase() === cfg.signer.toLowerCase() && att.enc_pubkey_hex === cfg.encPubkey, "config matches attestation");
ok(`attestation ${att.mock ? "(MOCK dev doc, accepted with allowMock)" : "verified (COSE + chain)"} pcr0=${att.pcr0_hex.slice(0, 16)}... signer=${att.signer_address}`);
const reg = new ethers.Contract(cfg.registry, ["function isEnclave(address) view returns (bool)"], provider);
must(await reg.isEnclave(att.signer_address), "signer registered on-chain");
ok("signer is registered in EnclaveRegistry");

// 2. faucet, deposit (the user may already hold a balance replayed from earlier deposits after resetEpoch)
const base = BigInt((await s.account().catch(() => ({ balance: "0" }))).balance || 0);
await (await usdt.mint(addr, U(10000))).wait();
await (await usdt.approve(cfg.vault, U(5000))).wait();
const dtx = await (await vault.deposit(U(5000))).wait();
ok(`faucet mint + deposit 5000 USDT (tx ${dtx.hash})`);
const a0 = await waitFor(async () => { const a = await s.account(); return BigInt(a.balance) === base + U(5000) ? a : null; }, "deposit credited in enclave");
must(a0._sigOk, "account receipt signature");
ok("enclave credited the deposit, receipt signature valid");

// 2b. one wallet signature authorizes a session key; everything below is signed by the session key
const sess = ethers.Wallet.createRandom();
const now = () => Math.floor(Date.now() / 1000);
const auth = await authorizeSession(wallet, s.dom, sess.address, now() + 3600);
s.useSession(sess, auth);
const a1 = await s.account();
must(a1._sigOk, "account query signed by the session key accepted");
ok(`session key ${sess.address} authorized; session-signed query accepted`);

// negative tests: each must be refused by the enclave
const expectReject = async (what, fn, re) => { let err; try { await fn(); } catch (x) { err = x.message; } must(err && re.test(err), `${what} rejected (${err})`); ok(`${what}: rejected (${err})`); };
const raw = async (signer, au, kind, msg) => { const { envelope } = await buildEnvelope(signer, s.dom, cfg.encPubkey, s.reply.pk, kind, msg, au); return s._post("/api/submit", { envelope }); };
const q = (n) => ({ trader: addr, nonce: n });
const expired = await authorizeSession(wallet, s.dom, sess.address, now() - 10);
await expectReject("expired session", () => raw(sess, expired, "query", q(s.nextNonce())), /session expired/);
await expectReject("forged session signature (random key, valid authorization for another key)", () => raw(ethers.Wallet.createRandom(), auth, "query", q(s.nextNonce())), /bad session signature/);
const evil = ethers.Wallet.createRandom();
const selfAuth = await authorizeSession(evil, s.dom, evil.address, now() + 3600);
await expectReject("session authorization not signed by the trader", () => raw(evil, selfAuth, "query", q(s.nextNonce())), /bad session authorization/);
await expectReject("session signature without any authorization", () => raw(sess, undefined, "query", q(s.nextNonce())), /bad signature/);
const rn = s.nextNonce();
const { envelope: rep } = await buildEnvelope(sess, s.dom, cfg.encPubkey, s.reply.pk, "query", q(rn), auth);
await s._post("/api/submit", { envelope: rep });
await expectReject("replay of the same signed envelope", () => s._post("/api/submit", { envelope: rep }), /stale nonce/);
const short = new ethers.Wallet(ethers.Wallet.createRandom().privateKey);
const au2 = await authorizeSession(wallet, s.dom, short.address, now() + 3600);
await raw(short, au2, "query", q(s.nextNonce()));
await raw(short, au2, "revoke", { trader: addr, session: short.address, nonce: s.nextNonce() });
await expectReject("revoked session", () => raw(short, au2, "query", q(s.nextNonce())), /session revoked/);

// 3. public outputs
const bands = await (await fetch(`${HOST}/api/bands`)).json();
must(verifySigned(bands, cfg.signer), "bands signature");
const bp = JSON.parse(bands.payload);
must(bp.ask.p10 !== "none" && bp.bid.p10 !== "none", "market maker liquidity visible as coarse bands: " + bands.payload);
ok(`liquidity bands ${JSON.stringify({ bid: bp.bid, ask: bp.ask })}`);
const rfq = await (await fetch(`${HOST}/api/rfq`, { method: "POST", body: JSON.stringify({ side: 0, size: "10000000" }) })).json();
must(verifySigned(rfq, cfg.signer) && JSON.parse(rfq.payload).answer === "full", "rfq full");
ok("RFQ 0.1 BTC buy answered: full (signed)");
const rfq2 = await (await fetch(`${HOST}/api/rfq`, { method: "POST", body: JSON.stringify({ side: 0, size: "100000000000" }) })).json();
must(JSON.parse(rfq2.payload).answer === "partial", "rfq partial");
ok("RFQ 1000 BTC buy answered: partial (signed)");

// 4. GTC order then cancel
const idx = BigInt((await (await fetch(`${HOST}/api/index`)).json()).price);
const far = await s.order({ side: 0, price: idx / 2n, size: 10_000_000 });
let ev = await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "ack" && x.orderHash === far.orderHash)), "ack");
ok(`encrypted GTC order accepted, ack receipt seq=${ev.seq} sigOk=${ev._sigOk}`);
await s.cancel(far.orderHash);
await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "cancel" && x.orderHash === far.orderHash && x.ok)), "cancel");
ok("order cancelled");

// 5. IOC buy 0.1 BTC crossing the MM book
const size = 10_000_000n;
const o = await s.order({ side: 0, price: idx * 1005n / 1000n, size, tif: 1 });
const fill = await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "fill" && x.orderHash === o.orderHash)), "fill receipt");
must(fill._sigOk && BigInt(fill.size) === size && fill.role === "taker", "fill receipt");
ok(`fill receipt: bought ${fill.size} (1e-8 BTC) @ ${fill.price}, pos ${fill.pos}, signature valid`);

// 6. batch -> on-chain root -> my Merkle proof
const proofOk = await waitFor(async () => {
  const a = await s.account();
  const c = a.committed;
  if (!c || c.pos !== a.pos || c.balance !== a.balance) return null;
  const root = await vault.stateRoot();
  if (root.toLowerCase() !== c.root.toLowerCase()) return null;
  const leaf = leafHash(addr, BigInt(c.balance), BigInt(c.pos), BigInt(c.entry), c.salt);
  must(leaf.toLowerCase() === c.leaf.toLowerCase(), "leaf recomputed locally equals enclave leaf");
  must(verifyProof(leaf, c.proof, root), "merkle proof against on-chain root");
  return { c, a };
}, "batch with my position settled on chain");
ok(`my balance/position verified: Merkle proof against on-chain root ${proofOk.c.root.slice(0, 18)}... (batch ${proofOk.c.batchId})`);
// the blob is read from the settleBatch calldata on chain only (the host blob endpoint is not used)
const bb = (await (await fetch(`${HOST}/api/batches`)).json()).batches.find((x) => x.batchId === proofOk.c.batchId);
const txin = (await provider.getTransaction(bb.tx)).data;
const dec = vault.interface.decodeFunctionData("settleBatch", txin);
const blob = ethers.getBytes(dec[5]);
const settled = (await provider.getTransactionReceipt(bb.tx)).logs.map((l) => { try { return vault.interface.parseLog(l); } catch { return null; } }).find((x) => x && x.name === "BatchSettled");
must(settled && settled.args.batchId.toString() === bb.batchId && ethers.keccak256(blob) === settled.args.blobHash, "keccak(calldata blob) equals the blobHash in the on-chain BatchSettled event");
const opened = openMyEntry(blob, s.reply.sk, cfg.encPubkey, proofOk.c.batchId);
must(opened, "blob entry found by my tag");
must(opened.trader.toLowerCase() === addr.toLowerCase() && opened.pos === proofOk.c.pos, "decrypted blob entry matches");
must(leafHash(addr, BigInt(opened.balance), BigInt(opened.pos), BigInt(opened.entry), opened.salt).toLowerCase() === proofOk.c.leaf.toLowerCase(), "leaf recomputed from the on-chain entry");
must(!Buffer.from(blob).toString("hex").includes(addr.toLowerCase().slice(2)), "no plaintext trader address in blob");
const pb = parseBlob(blob), n = pb.accounts.length;
must(pb.accounts.every((x) => x.ct.length === pb.accounts[0].ct.length) && pb.events.every((x) => x.ct.length === pb.events[0].ct.length), "all ciphertexts equal length per section");
const other = newKeypair();
must(openMyEntry(blob, other.sk, cfg.encPubkey, proofOk.c.batchId) === null, "another key finds no entry");
ok(`on-chain blob (${n} entries x ${pb.accounts[0].ct.length} B ct): found by tag, decrypted, leaf matches`);
const batches = (await (await fetch(`${HOST}/api/batches`)).json()).batches;
must(batches.length > 0 && batches[0].tx, "batches list");
for (const b of batches.slice(0, 3)) console.log(`     batch ${b.batchId} tx ${b.tx} root ${b.newRoot}`);

// 7. close the position
const o2 = await s.order({ side: 1, price: idx * 995n / 1000n, size, tif: 1 });
const fill2 = await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "fill" && x.orderHash === o2.orderHash)), "close fill");
must(BigInt(fill2.pos) === 0n, "position closed");
ok(`position closed @ ${fill2.price}, balance ${fill2.balance}`);

// 7a. odd lot: open 1234 (1.234e-5 BTC), then close exactly the position; no minimum size may block either
const lot = 1234n;
const o3 = await s.order({ side: 0, price: idx * 1005n / 1000n, size: lot, tif: 1 });
const f3 = await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "fill" && x.orderHash === o3.orderHash)), "odd lot fill");
must(BigInt(f3.pos) === lot, "odd lot position opened");
const o4 = await s.order({ side: 1, price: idx * 995n / 1000n, size: BigInt(f3.pos), tif: 1 });
const f4 = await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "fill" && x.orderHash === o4.orderHash)), "odd lot close fill");
must(BigInt(f4.pos) === 0n, "odd lot closed to zero");
ok(`odd lot ${lot} (1e-8 BTC) opened and closed to position 0`);

// 7b. order events on chain: GTC ack, cancel, IOC fill, close fill, read from settleBatch calldata only
const stranger = newKeypair();
const chainEvents = async () => {
  const out = [];
  let strangerHits = 0;
  for (const b of (await (await fetch(`${HOST}/api/batches`)).json()).batches) {
    if (!b.tx) continue;
    const tx = await provider.getTransaction(b.tx);
    if (!tx) continue;
    const bl = ethers.getBytes(vault.interface.decodeFunctionData("settleBatch", tx.data)[5]);
    must(ethers.keccak256(bl) === b.blobHash, "calldata blob hash");
    const pb = parseBlob(bl);
    for (const e of openMyEvents(pb, s.reply.sk, cfg.encPubkey, b.batchId)) out.push({ ...e, tx: b.tx });
    strangerHits += openMyEvents(pb, stranger.sk, cfg.encPubkey, b.batchId).length + (openMyEntry(pb, stranger.sk, cfg.encPubkey, b.batchId) ? 1 : 0);
  }
  return { out, strangerHits };
};
const seen = (r, type, hash) => r.out.find((x) => x.ev.type === type && x.ev.orderHash === hash);
const onchain = await waitFor(async () => {
  const r = await chainEvents();
  return seen(r, "ack", far.orderHash) && seen(r, "cancel", far.orderHash) && seen(r, "fill", o.orderHash) && seen(r, "fill", o2.orderHash) ? r : null;
}, "my order events in settleBatch calldata", 120000);
const f1 = seen(onchain, "fill", o.orderHash).ev;
must(f1.price === fill.price && f1.size === fill.size && f1.pos === fill.pos, "on-chain fill event equals the receipt");
const ackEv = seen(onchain, "ack", far.orderHash).ev;
must(ackEv.price === String(idx / 2n) && ackEv.size === "10000000" && ackEv.side === 0, "on-chain ack event equals my order");
must(onchain.strangerHits === 0, "another key finds no events or entries in any batch");
ok(`order events on chain, decrypted from calldata only: ack, cancel, fill, close fill (${onchain.out.length} events of mine, e.g. tx ${seen(onchain, "fill", o.orderHash).tx})`);

// 8. withdraw
const bal = BigInt(f4.balance); // after the odd-lot round trip
const amt = U(1000);
const before = await usdt.balanceOf(addr);
await s.withdraw(amt);
const wev = await waitFor(async () => (await s.poll(), s.events.find((x) => x.type === "withdraw")), "withdraw queued");
ok(`withdraw 1000 USDT queued (${wev.status})`);
await waitFor(async () => (await usdt.balanceOf(addr)) - before === amt, "USDT arrived from Vault");
ok(`withdrawal paid on chain: wallet USDT +${amt}`);
const fin = await s.account();
must(BigInt(fin.balance) === bal - amt, "balance reduced by withdrawal");
ok(`final enclave balance ${fin.balance}`);
console.log("E2E USER OK");
