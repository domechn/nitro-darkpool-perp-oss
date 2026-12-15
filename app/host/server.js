// UNTRUSTED host: relays ciphertext, feeds index price, forwards deposits, submits enclave-signed batches (relayer only pays gas).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { ethers } from "ethers";
import { enclaveCall } from "./enclave.js";
import { createKlines, backfillFromBinance, INTERVALS } from "./klines.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const PORT = Number(env.PORT || 8080);
const HOST = env.HOST || "127.0.0.1"; // the EC2 unit sets 0.0.0.0; its security group admits only the ALB
const ENCLAVE_ADDR = env.ENCLAVE_ADDR || "127.0.0.1:5005";
const RPC_URL = env.RPC_URL || "http://127.0.0.1:8545";
const CHAIN_ID = Number(env.CHAIN_ID || 31337);
const VAULT = env.VAULT_ADDRESS, REGISTRY = env.REGISTRY_ADDRESS, USDT = env.USDT_ADDRESS;
const RELAYER_KEY = env.RELAYER_KEY;
const KMS_KEY_ID = env.KMS_KEY_ID, MS_PARAM = env.MS_PARAM, AWS_REGION = env.AWS_REGION;
const SNAP_BUCKET = env.SNAPSHOT_BUCKET || "";
const SNAP_DIR = path.resolve(env.SNAPSHOT_DIR || path.join(__dirname, ".snapshots")); // local cache, S3 is the copy that survives an instance replacement
const INSURANCE = env.INSURANCE_ADDRESS || null; // account holding the insurance fund (the deployer); funded by an ordinary deposit
const START_BLOCK = env.START_BLOCK ? Number(env.START_BLOCK) : null;
const INDEX_MODE = env.INDEX_MODE || "binance"; // binance | fixed
const FRONTEND = path.resolve(env.FRONTEND_DIR || path.join(__dirname, "..", "frontend"));
// Provider URLs often carry an API key in the path or query: never send them to browsers or echo them in errors.
const rpcIsPlain = (() => { try { const u = new URL(RPC_URL); return !u.username && !u.password && !u.search && (u.pathname === "/" || u.pathname === ""); } catch { return false; } })();
const PUBLIC_RPC_URL = rpcIsPlain ? RPC_URL : null;
const redact = (s) => String(s).split(RPC_URL).join("<rpc>");
const log = (...a) => console.log(new Date().toISOString(), ...a);
const ec = (m, p) => enclaveCall(ENCLAVE_ADDR, m, p);

if (!VAULT || !REGISTRY || !USDT || !RELAYER_KEY) {
  console.error("missing env: VAULT_ADDRESS REGISTRY_ADDRESS USDT_ADDRESS RELAYER_KEY");
  process.exit(1);
}

const provider = new ethers.JsonRpcProvider(RPC_URL, CHAIN_ID, { staticNetwork: true, pollingInterval: 1000 });
const relayer = new ethers.NonceManager(new ethers.Wallet(RELAYER_KEY, provider));
const vaultAbi = [
  "event Deposit(address indexed user, uint256 amount, uint256 depositIndex)",
  "function nextBatchId() view returns (uint256)", "function stateRoot() view returns (bytes32)",
  "function depositCount() view returns (uint256)", "function depositsProcessed() view returns (uint256)",
  "function settleBatch(uint256,bytes32,bytes32,uint256,(address user,uint256 amount)[],bytes,bytes)",
];
const vault = new ethers.Contract(VAULT, vaultAbi, relayer);
const relayerAddr = new ethers.Wallet(RELAYER_KEY).address;

// The relayer pays gas for new wallets: it tops up a little tBNB and mints MockUSDT, once per address.
const FAUCET_USDT = 10_000n * 1_000_000n, FAUCET_BNB = ethers.parseEther(env.FAUCET_BNB || (CHAIN_ID === 97 ? "0.003" : "0.0005")), FAUCET_DAILY_MAX = Number(env.FAUCET_DAILY_MAX || 200);
const FAUCET_FILE = env.FAUCET_FILE || path.join(__dirname, "faucet-claims.json");
const usdtC = new ethers.Contract(USDT, ["function mint(address,uint256)"], relayer);
const claims = new Map(); // lowercase address -> unix s; persisted best-effort (the claim limit survives a host restart when the file is writable)
try { for (const [a, t] of Object.entries(JSON.parse(fs.readFileSync(FAUCET_FILE, "utf8")))) claims.set(a, t); } catch {}
let faucetBusy = Promise.resolve();
async function faucet(addr) {
  const a = ethers.getAddress(addr).toLowerCase();
  if (claims.has(a)) throw Object.assign(new Error("this address already claimed the faucet"), { code: 429 });
  if ([...claims.values()].filter((t) => t > Date.now() / 1000 - 86400).length >= FAUCET_DAILY_MAX) throw Object.assign(new Error("faucet daily limit reached"), { code: 429 });
  claims.set(a, Math.floor(Date.now() / 1000)); // reserve first so parallel requests cannot double-claim
  try {
    const run = faucetBusy.then(async () => {
      const out = {};
      const bal = await provider.getBalance(a);
      if (bal < FAUCET_BNB) { const tx = await relayer.sendTransaction({ to: a, value: FAUCET_BNB - bal }); out.bnbTx = tx.hash; await tx.wait(); }
      const m = await usdtC.mint(a, FAUCET_USDT); out.usdtTx = m.hash; await m.wait();
      return out;
    });
    faucetBusy = run.catch(() => {});
    const out = await run;
    try { fs.writeFileSync(FAUCET_FILE, JSON.stringify(Object.fromEntries(claims))); } catch {}
    return { ...out, usdt: FAUCET_USDT.toString(), bnb: FAUCET_BNB.toString() };
  } catch (e) { claims.delete(a); relayer.reset(); throw e; } // a failed attempt does not burn the claim
}

const state = { index: null, indexSrc: null, deposits: new Map(), nextDeposit: 0, batches: new Map(), blobs: new Map(), snapSaved: new Set(), lastBlock: null, enclaveUp: false, errors: [] };
const note = (e) => { e = redact(e); state.errors.push(`${new Date().toISOString()} ${e}`); state.errors = state.errors.slice(-20); log("ERR", e); };

// Index-price candles (mark/index, not trades: the pool has no public tape). History from Binance REST at boot.
const klines = createKlines();
if (INDEX_MODE === "binance") backfillFromBinance(klines, log);

// Demo trust shortcut: the host feeds the index price and the enclave does not verify it.
let walk = 60000;
async function fetchIndex() {
  if (INDEX_MODE === "fixed") { // local tests only (INDEX_MODE=binance in every deployment); INDEX_FILE lets a test script move the fixed price
    let px = Number(env.INDEX_FIXED || 60000);
    if (env.INDEX_FILE) try { px = Number(fs.readFileSync(env.INDEX_FILE, "utf8")) || px; } catch {}
    return { px, src: "fixed" };
  }
  try {
    const r = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT", { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    if (j.price) { walk = Number(j.price); return { px: walk, src: "binance" }; }
  } catch {}
  walk = Math.max(1000, walk * (1 + (Math.random() - 0.5) * 0.0004)); // fixed random walk fallback
  return { px: walk, src: "random-walk-fallback" };
}
async function priceLoop() {
  try {
    const { px, src } = await fetchIndex();
    const e6 = BigInt(Math.round(px * 100)) * 10000n; // price in USDT micro per BTC, cent precision
    await ec("price", { price: e6.toString() });
    state.index = e6.toString(); state.indexSrc = src;
    if (src !== "random-walk-fallback") klines.tick(px, Math.floor(Date.now() / 1000)); // keep fake data out of the chart
  } catch (e) { note("price: " + e.message); }
}

const aws = (...args) => new Promise((resolve, reject) => execFile("aws", [...args, "--region", AWS_REGION], { timeout: 30000 }, (e, out, err) => (e ? reject(new Error(err || e.message)) : resolve(out.trim()))));

// The enclave unseals its master secret itself (KMS with a Nitro attestation, over vsock). The host only hands over
// the instance role credentials and stores the KMS CiphertextBlob, which no one but an allowlisted enclave can open.
async function kmsInit() {
  if (!KMS_KEY_ID || !MS_PARAM) throw new Error("enclave needs kms_init but KMS_KEY_ID / MS_PARAM are not set");
  let ciphertext = "";
  try { ciphertext = await aws("ssm", "get-parameter", "--name", MS_PARAM, "--with-decryption", "--query", "Parameter.Value", "--output", "text"); }
  catch (e) { if (!/ParameterNotFound/.test(e.message)) throw e; }
  const c = JSON.parse(await aws("configure", "export-credentials", "--format", "process"));
  const r = await enclaveCall(ENCLAVE_ADDR, "kms_init", { region: AWS_REGION, key_id: KMS_KEY_ID, access_key_id: c.AccessKeyId, secret_access_key: c.SecretAccessKey, session_token: c.SessionToken, ciphertext_b64: ciphertext }, 60000);
  // no --overwrite: a stored master secret is never replaced
  if (r.created) await aws("ssm", "put-parameter", "--name", MS_PARAM, "--type", "SecureString", "--value", r.ciphertext_b64);
  state.keys = "ready";
  log(r.created ? "master secret created and sealed by KMS" : "master secret unsealed by KMS", { signer: r.signer_address });
}

// Sealed state snapshots (opaque to the host). One per batch: snapshots/<batchId>.bin. The upload must succeed before settleBatch.
const snapFile = (id) => path.join(SNAP_DIR, `${id}.bin`);
async function saveSnapshot(id, b64) {
  const buf = Buffer.from(b64, "base64");
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  fs.writeFileSync(snapFile(id) + ".tmp", buf);
  fs.renameSync(snapFile(id) + ".tmp", snapFile(id));
  if (SNAP_BUCKET) await aws("s3", "cp", snapFile(id), `s3://${SNAP_BUCKET}/snapshots/${id}.bin`, "--only-show-errors");
}
async function markLatest(id) { // informational pointer; recovery asks the chain for the batch id, never this file
  if (!SNAP_BUCKET) return;
  const f = path.join(SNAP_DIR, "latest");
  fs.writeFileSync(f, JSON.stringify({ batchId: id, ts: Date.now() }));
  await aws("s3", "cp", f, `s3://${SNAP_BUCKET}/latest`, "--only-show-errors");
}
async function snapshotSources(id) { // local cache first, then S3; the enclave verifies whatever it gets
  const out = [];
  try { out.push(["local", fs.readFileSync(snapFile(id)).toString("base64")]); } catch {}
  if (SNAP_BUCKET) {
    try {
      const f = snapFile(id) + ".s3";
      fs.mkdirSync(SNAP_DIR, { recursive: true });
      await aws("s3", "cp", `s3://${SNAP_BUCKET}/snapshots/${id}.bin`, f, "--only-show-errors");
      out.push(["s3", fs.readFileSync(f).toString("base64")]);
    } catch (e) { note(`snapshot ${id} not in S3: ${e.message.slice(0, 120)}`); }
  }
  return out;
}
// Chain root is non-zero: restore the enclave from the snapshot of the last settled batch. Returns "" on success, else the reason.
async function restoreFromSnapshot(nb, root) {
  if (nb === 0n) return "no settled batch";
  const id = (nb - 1n).toString();
  const srcs = await snapshotSources(id);
  if (!srcs.length) return `no snapshot for batch ${id}`;
  let why = "";
  for (const [name, b64] of srcs) {
    try {
      const r = await ec("restore", { chain_id: CHAIN_ID, vault: VAULT, batch_id: id, state_root: root, snapshot_b64: b64, insurance: INSURANCE });
      log("enclave restored from snapshot", name, { batchId: id, ...r });
      return "";
    } catch (e) { why = `${name}: ${e.message}`; note(`restore ${id} from ${name}: ${e.message}`); }
  }
  return why;
}

let configuring = false;
async function configure() {
  if (configuring) return;
  configuring = true;
  try { await configureLoop(); } finally { configuring = false; }
}
async function configureLoop() {
  for (;;) {
    try {
      let info = await ec("info");
      state.enclaveUp = true;
      if (info.keys_ready === false) {
        state.keys = "pending";
        try { await kmsInit(); } catch (e) { state.keys = "error: " + e.message.slice(0, 300); await new Promise((r) => setTimeout(r, 8000)); throw e; }
        info = await ec("info");
      }
      if (!info.configured) {
        const [nb, root, dc] = await Promise.all([vault.nextBatchId(), vault.stateRoot(), vault.depositCount()]);
        if (root !== ethers.ZeroHash) {
          const why = await restoreFromSnapshot(nb, root);
          if (why) {
            // no valid snapshot for the chain root: refuse service; the owner's Vault.resetEpoch() (testnet only) is the manual way out
            state.awaitingReset = true; state.restoreError = why;
            note(`chain root is non-zero and the enclave cannot restore (${why}): waiting for a snapshot or the owner's Vault.resetEpoch()`);
            await new Promise((r) => setTimeout(r, 10000));
            continue;
          }
          state.awaitingReset = false; state.restoreError = null;
          state.nextDeposit = Number((await ec("info")).deposits_processed); // deposits above the snapshot are replayed from the host's list
          return;
        }
        state.awaitingReset = false; state.restoreError = null; state.nextDeposit = 0;
        await ec("configure", { chain_id: CHAIN_ID, vault: VAULT, next_batch_id: nb.toString(), prev_root: root, insurance: INSURANCE });
        log("enclave configured", { nextBatchId: nb.toString(), deposits: dc.toString() });
      }
      return;
    } catch (e) { note("enclave not ready: " + e.message); await new Promise((r) => setTimeout(r, 2000)); }
  }
}

async function depositLoop() {
  try {
    const head = await provider.getBlockNumber();
    if (state.lastBlock === null) state.lastBlock = (START_BLOCK ?? Math.max(0, head - 5000)) - 1;
    for (let from = state.lastBlock + 1; from <= head; from += 2000) {
      const to = Math.min(head, from + 1999);
      for (const l of await vault.queryFilter(vault.filters.Deposit(), from, to)) {
        state.deposits.set(Number(l.args.depositIndex), { user: l.args.user, amount: l.args.amount.toString(), tx: l.transactionHash });
      }
    }
    state.lastBlock = head;
    while (state.deposits.has(state.nextDeposit)) {
      const d = state.deposits.get(state.nextDeposit);
      await ec("deposit", { user: d.user, amount: d.amount, index: state.nextDeposit });
      log("deposit forwarded", state.nextDeposit, d.user, d.amount);
      state.nextDeposit++;
    }
  } catch (e) { note("deposits: " + e.message); }
}

async function batchLoop() {
  try {
    const next = Number(await vault.nextBatchId());
    const { batches } = await ec("batches", { since: next });
    for (const b of batches) {
      state.blobs.set(Number(b.batchId), b.blob);
      const id = Number(b.batchId);
      if (id !== next || state.batches.get(id)?.tx) continue;
      const rec = { batchId: b.batchId, prevRoot: b.prevRoot, newRoot: b.newRoot, blobHash: b.blobHash, depositsProcessed: b.depositsProcessed, withdrawals: b.withdrawals, ts: b.ts, signer: b.signer };
      try {
        if (b.snapshot && !state.snapSaved.has(id)) { await saveSnapshot(id, b.snapshot); state.snapSaved.add(id); }
        else if (!b.snapshot) throw new Error("enclave batch has no snapshot");
        // legacy tx, 2x the node gas price with a floor (GAS_FLOOR_GWEI, default 1 on BSC testnet, 0 elsewhere, e.g. opBNB where the price is a few wei)
        const fd = (await provider.getFeeData()).gasPrice ?? 0n;
        const floor = ethers.parseUnits(env.GAS_FLOOR_GWEI ?? (CHAIN_ID === 97 ? "1" : "0"), "gwei"); // 1 gwei is what mined reliably on chain 97
        const gasPrice = fd * 2n > floor ? fd * 2n : floor;
        const tx = await vault.settleBatch(b.batchId, b.prevRoot, b.newRoot, b.depositsProcessed, b.withdrawals.map((w) => [w.user, w.amount]), b.blob, b.sig, { type: 0, gasPrice });
        rec.tx = tx.hash; state.batches.set(id, rec);
        // a public RPC can accept a tx and then drop it; do not wait forever (that stalls every later batch)
        const rc = await Promise.race([tx.wait(), new Promise((r) => setTimeout(() => r(null), 90000))]);
        if (!rc) { note(`settleBatch ${id}: ${tx.hash} not mined in 90 s, resending`); state.batches.delete(id); relayer.reset(); return; }
        rec.block = rc.blockNumber;
        log("batch settled", id, tx.hash);
        markLatest(id).catch((e) => note("latest pointer: " + e.message));
      } catch (e) { note(`settleBatch ${id}: ${(e.shortMessage || e.message)}`); relayer.reset(); }
      return;
    }
  } catch (e) { note("batches: " + e.message); }
}

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml" };
// The page holds a session key and asks the wallet for signatures: no framing, no third-party script, no MIME sniffing.
const SEC_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer",
};
const send = (res, code, body, type = "application/json") => { res.writeHead(code, { "content-type": type, "cache-control": "no-store", ...SEC_HEADERS }); res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let n = 0; const ch = [];
  req.on("data", (d) => { n += d.length; if (n > 65536) { reject(new Error("body too large")); req.destroy(); } else ch.push(d); });
  req.on("end", () => resolve(Buffer.concat(ch).toString()));
});

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (u.pathname === "/health") return send(res, 200, { ok: true, enclave: state.enclaveUp, keys: state.keys || "ready", awaitingReset: !!state.awaitingReset, restoreError: state.restoreError || null, index: state.index, errors: state.errors.filter((x) => Date.now() - Date.parse(x.slice(0, 24)) < 60000).slice(-3) });
    if (u.pathname === "/api/config") {
      const info = await ec("info");
      if (info.keys_ready === false) return send(res, 503, { error: "enclave keys not initialized", keys: state.keys });
      return send(res, 200, { chainId: CHAIN_ID, rpcUrl: PUBLIC_RPC_URL, vault: VAULT, registry: REGISTRY, usdt: USDT, relayer: relayerAddr, signer: info.signer_address, encPubkey: info.enc_pubkey_hex, mock: info.mock, indexSource: state.indexSrc, minSizeE8: info.min_size_e8, mmrBp: info.mmr_bp, liqFeeBp: info.liq_fee_bp, insurance: info.insurance, insuranceBalance: info.insurance_balance, socializedLoss: info.socialized_loss });
    }
    if (u.pathname === "/api/attestation") {
      const nonce = u.searchParams.get("nonce") || "";
      if (!/^[0-9a-fA-F]{0,128}$/.test(nonce)) return send(res, 400, { error: "nonce must be hex" });
      return send(res, 200, await ec("attestation", { nonce }));
    }
    if (u.pathname === "/api/index") return send(res, 200, { price: state.index, source: state.indexSrc });
    if (u.pathname === "/api/klines") {
      const interval = u.searchParams.get("interval") || "1m";
      if (!(interval in INTERVALS)) return send(res, 400, { error: "interval must be one of " + Object.keys(INTERVALS).join(",") });
      const limit = Math.min(1500, Math.max(1, Number(u.searchParams.get("limit")) || 300));
      return send(res, 200, { interval, source: "index", indexSource: state.indexSrc, bars: klines.get(interval, limit) });
    }
    if (u.pathname === "/api/faucet" && req.method === "POST") {
      let b; try { b = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: "bad json" }); }
      if (typeof b.address !== "string" || !ethers.isAddress(b.address)) return send(res, 400, { error: "bad address" });
      try { return send(res, 200, await faucet(b.address)); } catch (e) { return send(res, e.code === 429 ? 429 : 502, { error: redact(e.shortMessage || e.message) }); }
    }
    if (u.pathname === "/api/bands") return send(res, 200, await ec("bands"));
    if (u.pathname === "/api/rfq" && req.method === "POST") return send(res, 200, await ec("rfq", JSON.parse(await readBody(req))));
    if (u.pathname === "/api/submit" && req.method === "POST") {
      const { envelope } = JSON.parse(await readBody(req));
      if (typeof envelope !== "string" || !/^0x[0-9a-fA-F]+$/.test(envelope)) return send(res, 400, { error: "bad envelope" });
      return send(res, 200, await ec("submit", { envelope }));
    }
    let m;
    if ((m = u.pathname.match(/^\/api\/mailbox\/(0x[0-9a-fA-F]{40})$/))) return send(res, 200, await ec("mailbox", { trader: m[1], after: u.searchParams.get("after") || "0" }));
    if (u.pathname === "/api/batches") return send(res, 200, { batches: [...state.batches.values()].sort((a, b) => Number(b.batchId) - Number(a.batchId)).slice(0, 50) });
    if ((m = u.pathname.match(/^\/api\/batch\/(\d+)\/blob$/))) {
      const b = state.blobs.get(Number(m[1]));
      return b ? send(res, 200, { batchId: m[1], blob: b }) : send(res, 404, { error: "unknown batch" });
    }
    let p = path.normalize(path.join(FRONTEND, u.pathname === "/" ? "index.html" : u.pathname));
    if (!p.startsWith(FRONTEND + path.sep) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return send(res, 404, { error: "not found" });
    return send(res, 200, fs.readFileSync(p), MIME[path.extname(p)] || "application/octet-stream");
  } catch (e) { return send(res, 502, { error: redact(e.message) }); }
});

server.listen(PORT, HOST, () => log(`host listening on ${HOST}:${PORT} enclave=${ENCLAVE_ADDR} chain=${CHAIN_ID}`));
await configure();
// An enclave that restarted behind our back (systemctl restart darkpool-enclave) comes back without keys or config: redo init + restore.
async function watchdog() {
  try {
    const info = await ec("info");
    if (info.keys_ready === false || info.configured === false) { state.enclaveUp = true; configure(); }
  } catch (e) { state.enclaveUp = false; }
}
for (const [fn, ms] of [[priceLoop, 3000], [depositLoop, 2000], [batchLoop, 3000], [watchdog, 3000]]) {
  const run = async () => { await fn(); setTimeout(run, ms); };
  run();
}
