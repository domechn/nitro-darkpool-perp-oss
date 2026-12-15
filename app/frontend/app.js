// Frontend. Libraries are vendored in vendor/darkpool.bundle.js (ethers + @noble + client lib). No CDN.
const { ethers, Session, verifySigned, leafHash, verifyProof, eciesDecrypt, unhex, pkOf, parseBlob, openMyEntry, openMyEvents } = DP;
const $ = (id) => document.getElementById(id);
let cfg, provider, signer, addr, session, vault, usdt, pollTimer;
let lastIdx = 0, walRaw = null, lastAccount = null, liveToasts = false, ordering = false, tickN = 0, lastBatches = [], verifiedBatch = null;

// ---------- formatting and parsing ----------
class UserErr extends Error {}
// decimal string -> BigInt with `d` decimals, extra digits cut off (round down); null when not a plain number
const dec = (s, d) => { s = String(s).trim(); if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null; const [i, f = ""] = s.split("."); return BigInt(i || "0") * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d)); };
const fmtUsd = (v) => (Number(v) / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 });
const fmtBtc = (v) => (Number(v) / 1e8).toFixed(4);
const fmtQty = (v) => { const n = BigInt(v), a = n < 0n ? -n : n; return (n < 0n ? "-" : "") + (a / 100000000n).toString() + (a % 100000000n ? "." + (a % 100000000n).toString().padStart(8, "0").replace(/0+$/, "") : ""); };
const short = (h) => h.slice(0, 10) + "..." + h.slice(-4);
const MAX_LEV = 10n; // isolated margin, fixed 10x (see enclave engine.go)
const api = async (p, o) => { const r = await fetch(p, o); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.statusText); return j; };
const log = (m, cls = "") => { const d = document.createElement("div"); d.className = cls; d.textContent = new Date().toLocaleTimeString() + "  " + m; $("log").prepend(d); while ($("log").children.length > 500) $("log").lastChild.remove(); limitRows($("log"), "log"); };
const EXPLORER = { 97: "https://testnet.bscscan.com", 5611: "https://testnet.opbnbscan.com" };
// Host and RPC strings are untrusted: escape them before they reach innerHTML.
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const txUrl = (h) => (cfg && EXPLORER[cfg.chainId] ? `${EXPLORER[cfg.chainId]}/tx/${h}` : null);
const explorer = (tx, id) => (txUrl(tx) ? `<a target="_blank" rel="noopener" href="${esc(txUrl(tx))}">${esc(tx.slice(0, 14))}...</a>` : `<a target="_blank" href="/api/batch/${esc(id)}/blob" title="${esc(tx)}">${esc(tx.slice(0, 14))}...</a>`);

// ---------- readable errors ----------
function human(e) {
  const raw = e.shortMessage || e.message || String(e);
  const details = [...new Set([e.code, e.shortMessage, e.message, e.reason, e.info && e.info.error && e.info.error.message].filter(Boolean).map(String))].join("\n").slice(0, 1200);
  let msg;
  let m;
  if (e instanceof UserErr) msg = e.message;
  else if (e.code === "ACTION_REJECTED" || e.code === 4001 || /user (rejected|denied)|rejected the request/i.test(raw)) msg = "You rejected the request in your wallet.";
  else if (/insufficient funds for (intrinsic|gas)|INSUFFICIENT_FUNDS/i.test(raw)) msg = "Not enough tBNB to pay gas. Use \"Get test funds\" first.";
  else if (/transfer amount exceeds balance|ERC20InsufficientBalance/i.test(raw)) msg = "Not enough USDT in your wallet.";
  else if (/could not coalesce|missing revert data|CALL_EXCEPTION|execution reverted/i.test(raw)) msg = "The transaction was rejected by the chain. Check that you have enough USDT and tBNB for gas.";
  else if (/session (revoked|expired)/i.test(raw)) msg = "Your session key expired or was revoked. Try again and approve a new one in your wallet.";
  else if ((m = /withdraw exceeds available (\d+)/i.exec(raw))) msg = `Withdraw is more than your available margin (${fmtUsd(m[1])} USDT).`;
  else if (/size must be > ?0/i.test(raw)) msg = "Amount too small: it rounds to 0 BTC.";
  else if (/rate limited/i.test(raw)) msg = "Too many orders in a few seconds. Wait for the next batch (about 15 s) and try again.";
  else if (/price must be > ?0/i.test(raw)) msg = "Limit price must be greater than 0.";
  else if (/price\/size out of range/i.test(raw)) msg = "Price or size is out of range.";
  else if (/insufficient margin/i.test(raw)) msg = "Not enough margin for this order. Deposit more or reduce the size.";
  else if (/stale nonce/i.test(raw)) msg = "The request arrived out of order. Please try again.";
  else if (/no index price/i.test(raw)) msg = "The enclave has no index price yet. Try again in a few seconds.";
  else if (/already claimed/i.test(raw)) msg = "This address already claimed test funds.";
  else if (/daily limit/i.test(raw)) msg = "The faucet is out of funds for today. Try again tomorrow.";
  else if (/enclave keys not initialized/i.test(raw)) msg = "The enclave is still starting. Try again in a minute.";
  else if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) msg = "Cannot reach the host. Check your connection.";
  else if (/MetaMask not found/i.test(raw)) msg = "No wallet found. Install MetaMask or open this page in a wallet browser.";
  else if (/timeout|timed out/i.test(raw)) msg = "The request timed out. Try again.";
  else msg = "Something went wrong. Expand the details for the raw error.";
  return { msg, details: details || raw };
}

// ---------- toasts ----------
function toast(kind, title, body = "", o = {}) {
  const box = $("toasts");
  while (box.children.length >= 5) box.firstChild.remove();
  const el = document.createElement("div");
  const ic = document.createElement("span"), main = document.createElement("div"), x = document.createElement("button");
  ic.className = "ic"; x.className = "x"; x.type = "button"; x.textContent = "\u00d7"; x.setAttribute("aria-label", "Close");
  el.append(ic, main, x); box.append(el);
  let timer;
  const close = () => { clearTimeout(timer); el.remove(); };
  x.addEventListener("click", close);
  const h = {
    update(k, t, b = "", op = {}) {
      clearTimeout(timer);
      el.className = "toast " + k; el.setAttribute("role", k === "err" ? "alert" : "status");
      ic.replaceChildren(); if (op.spin) { const s = document.createElement("span"); s.className = "spin"; ic.append(s); } else ic.textContent = k === "ok" ? "\u2713" : k === "err" ? "!" : k === "warn" ? "!" : "i";
      main.replaceChildren();
      const T = document.createElement("div"); T.className = "t"; T.textContent = t; main.append(T);
      if (b) { const B = document.createElement("div"); B.className = "b"; B.textContent = b; main.append(B); }
      if (op.tx) { const u = txUrl(op.tx); const B = document.createElement("div"); B.className = "b mono"; if (u) { const a = document.createElement("a"); a.href = u; a.target = "_blank"; a.rel = "noopener"; a.textContent = (cfg && cfg.chainId === 5611 ? "View on opBNBScan: " : "View on BscScan: ") + short(op.tx); B.append(a); } else B.textContent = "tx " + short(op.tx); main.append(B); }
      if (op.details) { const d = document.createElement("details"), s = document.createElement("summary"), p = document.createElement("pre"); s.textContent = "Details"; p.textContent = op.details; d.append(s, p); main.append(d); }
      const ttl = op.ttl ?? (k === "ok" ? 6000 : k === "err" ? 15000 : k === "warn" ? 9000 : 0);
      if (ttl) timer = setTimeout(close, ttl);
    },
    close,
  };
  h.update(kind, title, body, o);
  return h;
}

// ---------- button feedback: every action goes through act() ----------
function setBusy(b, label) {
  b.dataset.label = b.innerHTML; b.setAttribute("aria-busy", "true"); b.disabled = true;
  b.innerHTML = `<span class="spin" aria-hidden="true"></span><span class="lbl"></span>`; b.querySelector(".lbl").textContent = label;
}
function clearBusy(b) { b.removeAttribute("aria-busy"); b.innerHTML = b.dataset.label; b.disabled = false; }
// change a button's idle label even while it shows a spinner
const setLabel = (id, text) => { const b = $(id); if (isBusy(b)) b.dataset.label = text; else b.textContent = text; };
const isBusy = (b) => b.getAttribute("aria-busy") === "true";

const NO_WALLET = new Set(["connect", "att", "rfq", "disconnect"]);
const SIGNS = new Set(["place", "refresh", "closePos", "cancelAll", "wd", "verify"]);
function act(id, busy, fail, fn) {
  return async () => {
    const b = $(id); if (isBusy(b) || b.disabled) return;
    setBusy(b, busy + "...");
    const t = toast("info", busy + "...", "", { spin: true });
    const ctx = { step(body, o = {}) { t.update("info", busy + "...", body, { spin: true, ...o }); if (o.label) b.querySelector(".lbl").textContent = o.label; } };
    try {
      if (!NO_WALLET.has(id) && !session) throw new UserErr("Connect your wallet first.");
      if (SIGNS.has(id) && !hasDerivedViewKey()) await ensureViewKey(ctx);
      if (SIGNS.has(id) && !sessionLive()) await authorize(ctx);
      const r = (await fn(ctx)) || {};
      const res = typeof r === "string" ? { title: r } : r;
      t.update(res.kind || "ok", res.title || busy.replace(/ing$/, "ed"), res.body || "", { tx: res.tx, ttl: res.kind === "info" ? 6000 : undefined });
    } catch (e) {
      const h = human(e);
      if (/session (revoked|expired)/.test(e.message || "") && session) { localStorage.removeItem(sessKey()); session.clearSession(); renderSession(); }
      t.update("err", fail, h.msg, { details: h.details });
      log(`ERROR ${fail}: ${h.details.split("\n")[0]}`, "bad");
    } finally { clearBusy(b); validate(); }
  };
}
const waitTx = (tx) => Promise.race([tx.wait(), new Promise((_, rj) => setTimeout(() => rj(new UserErr("Still pending after 150 s. Check the transaction in the block explorer, then try again.")), 150000))]);

// ---------- session & deterministic view key ----------
const SESSION_TTL = 24 * 3600;
const sessKey = () => `dp-sess-${cfg.chainId}-${cfg.vault}-${addr}`.toLowerCase();
const viewKeyStore = () => `dp-viewkey-v1-${cfg.chainId}-${cfg.vault}-${addr}`.toLowerCase();
const hasDerivedViewKey = () => !!session && !!localStorage.getItem(viewKeyStore());
const sessionLive = () => session && session.sess && session.auth.expiry > Date.now() / 1000 + 60;

async function ensureViewKey(ctx) {
  if (hasDerivedViewKey()) return;
  if (ctx) ctx.step("Confirm the view-key signature in your wallet (recovers your history on any browser)");
  const kp = await DP.deriveViewKey(signer, session.dom);
  localStorage.setItem(viewKeyStore(), Array.from(kp.sk, (b) => b.toString(16).padStart(2, "0")).join(""));
  session.reply = kp;
  session.after = 0;
  shownIdx.clear(); seen.clear();
  scannedFor = ""; scanned.clear(); chainEvents = [];
  log("view key derived deterministically from your wallet (recoverable across browsers/devices)", "ok");
}

function renderSession() {
  const live = sessionLive();
  $("sessInfo").textContent = !session ? "-" : live ? `active until ${new Date(session.auth.expiry * 1000).toLocaleString()}` : "none (next action asks for one signature)";
  $("sessInfo").className = "pill " + (live ? "ok" : "mut");
  validate();
}
function loadSession() {
  try { const v = JSON.parse(localStorage.getItem(sessKey()) || "null"); if (v && v.auth.expiry > Date.now() / 1000 + 60) session.useSession(new ethers.Wallet(v.pk), v.auth); } catch { /* ignore a corrupt entry */ }
  renderSession();
}
async function authorize(ctx) {
  if (ctx) ctx.step("Confirm the session authorization in your wallet (one signature)");
  const old = sessionLive() ? session.sess.address : null;
  const w = ethers.Wallet.createRandom();
  // sign the new key first: if the user rejects, the old session stays valid
  const auth = await DP.authorizeSession(signer, session.dom, w.address, Math.floor(Date.now() / 1000) + SESSION_TTL);
  if (old) await session.revoke(old).catch(() => {});
  localStorage.setItem(sessKey(), JSON.stringify({ pk: w.privateKey, auth }));
  session.useSession(w, auth); renderSession();
  log("session key authorized (one wallet signature); orders, cancels, queries and withdraw requests no longer open the wallet", "ok");
  return { title: "Session key authorized", body: "Orders, cancels and queries no longer open your wallet." };
}
async function revokeSession() {
  if (!sessionLive()) return "No active session";
  await session.revoke(session.sess.address);
  localStorage.removeItem(sessKey()); session.clearSession(); renderSession();
  log("session revoked");
  return { title: "Session revoked", body: "The next action asks for one new signature." };
}

function resetUi() {
  clearInterval(pollTimer); shownIdx.clear(); seen.clear(); session = signer = usdt = vault = null; addr = null; lastAccount = null; verifiedBatch = null; walRaw = null; liveToasts = false;
  $("who").textContent = ""; $("net").textContent = "no wallet"; setLabel("connect", "Connect MetaMask"); $("walBal").textContent = "-"; $("vaultBal").textContent = "-";
  $("acct").innerHTML = ""; $("fills").innerHTML = ""; $("wdStatus").textContent = "";
  renderSession(); renderAccount(null); renderFills();
}

// interactive=false restores an already authorized account without any wallet prompt
async function init(interactive) {
  await loadCfg();
  if (!window.ethereum) throw new Error("MetaMask not found");
  provider = new ethers.BrowserProvider(window.ethereum);
  const hexId = "0x" + cfg.chainId.toString(16);
  if (interactive) await provider.send("eth_requestAccounts", []);
  else if (!(await provider.send("eth_accounts", [])).length) return resetUi();
  if ((await provider.send("eth_chainId", [])).toLowerCase() !== hexId) {
    if (!interactive) { $("net").textContent = "wrong network: click Connect"; return; }
    try { await provider.send("wallet_switchEthereumChain", [{ chainId: hexId }]); }
    catch (e) {
      const params = cfg.chainId === 5611
        ? { chainId: hexId, chainName: "opBNB Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: ["https://opbnb-testnet-rpc.bnbchain.org"], blockExplorerUrls: ["https://testnet.opbnbscan.com"] }
        : cfg.chainId === 97
        ? { chainId: hexId, chainName: "BSC Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: ["https://bsc-testnet.publicnode.com"], blockExplorerUrls: ["https://testnet.bscscan.com"] }
        : { chainId: hexId, chainName: "Local anvil", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: [cfg.rpcUrl] };
      await provider.send("wallet_addEthereumChain", [params]);
    }
  }
  provider = new ethers.BrowserProvider(window.ethereum);
  signer = await provider.getSigner();
  addr = await signer.getAddress();
  usdt = new ethers.Contract(cfg.usdt, ["function approve(address,uint256)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"], signer);
  vault = new ethers.Contract(cfg.vault, ["function deposit(uint256)", "function stateRoot() view returns (bytes32)"], signer);
  session = new Session(signer, location.origin, cfg);
  // account() polls the mailbox too; without this, a fill that arrives during a query is never shown or marked
  const poll = session.poll.bind(session);
  session.poll = async () => { const evs = await poll(); evs.forEach(showEvent); return evs; };
  // Load deterministically derived X25519 view key (falls back to legacy random key until interactive Connect derives it)
  const derived = localStorage.getItem(viewKeyStore());
  const legacy = localStorage.getItem(`dp-reply-${cfg.chainId}-${cfg.vault}-${addr}`.toLowerCase());
  const saved = derived || legacy;
  if (saved) { const sk = unhex(saved); session.reply = { sk, pk: pkOf(sk) }; }
  loadSession();
  $("net").textContent = "chain " + cfg.chainId; $("who").textContent = addr;
  try { myFills = JSON.parse(localStorage.getItem(fillKey()) || "[]"); } catch { myFills = []; }
  drawMarkers(); renderFills();
  setLabel("connect", "Connected");
  liveToasts = false;
  clearInterval(pollTimer); pollTimer = setInterval(tick, 3000); tick();
}
async function loadCfg() { cfg = await api("/api/config"); if (cfg.mmrBp) setMmr(cfg.mmrBp); }

// ---------- polling ----------
async function tick() {
  try {
    const i = await api("/api/index"); lastIdx = Number(i.price);
    $("idx").textContent = "index: " + (lastIdx / 1e6).toLocaleString() + " (" + i.source + ")";
    if (session) $("net").textContent = "chain " + cfg.chainId;
    if (!$("price").value) $("price").placeholder = "index +0.2% = " + Math.round(lastIdx / 1e6 * 1.002);
    validate(); // keep the order preview in step with the price used to convert
    if (usdt) { walRaw = await usdt.balanceOf(addr); $("walBal").textContent = fmtUsd(walRaw); }
    const b = await api("/api/bands"); const p = JSON.parse(b.payload);
    const pill = (v) => `<span class="pill ${esc(v)}">${esc(v)}</span>`;
    const sigOk = verifySigned(b, cfg.signer);
    $("bands").innerHTML = `bids &nbsp;+-0.1% ${pill(p.bid.p10)} &nbsp;+-0.5% ${pill(p.bid.p50)}<br>asks &nbsp;+-0.1% ${pill(p.ask.p10)} &nbsp;+-0.5% ${pill(p.ask.p50)}<br><span class="${sigOk ? "ok" : "bad"}">enclave signature ${sigOk ? "valid" : "INVALID"}</span>`;
    lastBatches = (await api("/api/batches")).batches;
    $("batches").innerHTML = lastBatches.length ? "<tr><th>#</th><th>tx</th><th>new root</th><th>deposits</th><th>withdrawals</th></tr>" +
      lastBatches.map((x) => `<tr><td>${esc(x.batchId)}</td><td>${x.tx ? explorer(x.tx, x.batchId) : "pending"}</td><td class="mono">${esc(x.newRoot.slice(0, 18))}...</td><td>${esc(x.depositsProcessed)}</td><td>${esc(x.withdrawals.length)}</td></tr>`).join("") : "";
    limitRows($("batches"), "batches");
    checkWithdrawPaid();
    if (session) { await session.poll(); liveToasts = true; }
    if (session && tickN % 5 === 0) scanChainEvents().catch(() => {});
    if (sessionLive() && !ordering && ++tickN % 4 === 0 && ![...document.querySelectorAll("button[aria-busy=true]")].length) await refreshAccount().catch(() => {});
  } catch (e) { $("net").textContent = "host unreachable"; }
  validate();
}

// ---------- account ----------
async function refreshAccount() { const a = await session.account(); renderAccount(a); return a; }
function liqCell(a) {
  const p = liqPrice(a.balance, a.pos, a.entry);
  if (p === null) return "--";
  const ix = Number(a.index) || lastIdx, d = ix ? ` <small class="mut">(${((p / ix - 1) * 100).toFixed(1)}% vs index)</small>` : "";
  return fmtUsd(Math.round(p)) + d;
}
function renderAccount(a) {
  lastAccount = a;
  const el = $("acct");
  if (!session) { drawLiqLine(null); renderPositions(null); renderOrders(null); el.innerHTML = `<tr><td>Connect a wallet to see your private account.</td></tr>`; $("vaultBal").textContent = "-"; return; }
  if (!a) { renderPositions(null); renderOrders(null); el.innerHTML = `<tr><td>No data yet. Press "Query account".</td></tr>`; return; }
  const c = a.committed;
  el.innerHTML = `<tr><td>balance</td><td class="r num">${fmtUsd(a.balance)} USDT</td></tr>
    <tr><td>equity / available</td><td class="r num">${fmtUsd(a.equity)} / ${fmtUsd(a.available)}</td></tr>
    <tr><td>committed in batch</td><td class="r num">${c ? esc(c.batchId) + " (root " + esc(c.root.slice(0, 14)) + "...)" : "none yet"}</td></tr>` +
    (BigInt(a.balance) === 0n && BigInt(a.pos) === 0n ? `<tr><td colspan="2" class="mut">No funds in the Vault yet. Get test funds, then deposit.</td></tr>` : "");
  $("vaultBal").textContent = fmtUsd(a.available) + " USDT";
  drawLiqLine(liqPrice(a.balance, a.pos, a.entry));
  renderPositions(a); renderOrders(a);
  const nb = $("verifyNew"), newer = verifiedBatch !== null && c && String(c.batchId) !== String(verifiedBatch);
  nb.replaceChildren();
  if (newer) { const b = document.createElement("button"); b.textContent = "Verify batch " + c.batchId; b.onclick = () => $("verify").click(); nb.append(`Newer batch ${c.batchId} contains your account. The result below is for batch ${verifiedBatch}. `, b); }
  validate();
}
function renderPositions(a) {
  const el = $("posTbl"), pos = a ? BigInt(a.pos) : 0n;
  if (!a || pos === 0n) { el.replaceChildren(); el.dataset.empty = a ? "No open position. Place an order to open one." : "Connect a wallet to see your position."; return; }
  const q = pos < 0n ? -pos : pos, long = pos > 0n, idx = BigInt(a.index || Math.round(lastIdx)), E8 = 100000000n;
  const notional = (q * idx) / E8, initM = (q * BigInt(a.entry)) / E8 / MAX_LEV, pnl = BigInt(a.uPnl);
  const pct = initM > 0n ? Number((pnl * 10000n) / initM) / 100 : 0, sg = pnl > 0n ? "+" : "", cls = pnl > 0n ? "ok" : pnl < 0n ? "bad" : "";
  const row = (k, v) => `<tr><td>${k}</td><td class="r num">${v}</td></tr>`;
  el.innerHTML = row("Side", `<span class="tag ${long ? "buy" : "sell"}">${long ? "Long \u25B2" : "Short \u25BC"}</span>`) + row("Size", fmtQty(q) + " BTC") +
    row("Entry price", fmtUsd(a.entry)) + row("Index (mark) price", fmtUsd(idx)) + row("Notional", fmtUsd(notional) + " USDT") +
    row("Unrealized PnL<br><small class=\"mut\">% of initial margin</small>", `<span class="${cls}">${sg}${fmtUsd(pnl)} USDT (${sg}${pct.toFixed(2)}%)</span>`) +
    row("Liquidation at<br><small class=\"mut\">enclave liquidates at " + (cfg && cfg.mmrBp ? cfg.mmrBp / 100 : 5) + "% maintenance margin</small>", liqCell(a));
}
function renderOrders(a) {
  const el = $("ordersTbl");
  if (!a || !a.openOrders.length) { el.replaceChildren(); el.dataset.empty = a ? "No open orders. Resting (GTC) orders show here until filled or cancelled." : "Connect a wallet to see your open orders."; return; }
  const rows = a.openOrders.map((o) => ({ o, ack: (seen.get(String(o.orderHash).toLowerCase()) || []).find((e) => e.type === "ack") })).sort((x, y) => Number(y.ack?.ts || 0) - Number(x.ack?.ts || 0));
  el.innerHTML = '<tr><th></th><th>time</th><th>side</th><th class="r">limit</th><th class="r">qty</th><th class="r" title="* = partially filled">filled</th><th class="r">left</th><th>TIF</th></tr>' +
    rows.map(({ o, ack }) => {
      const filled = ack ? BigInt(ack.size) - BigInt(o.size) : null;
      return `<tr><td><button class="danger" data-cancel="${/^0x[0-9a-f]{64}$/i.test(o.orderHash) ? o.orderHash : ""}">Cancel</button></td><td>${ack ? new Date(Number(ack.ts) * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "-"}</td><td><span class="tag ${o.side === 0 ? "buy" : "sell"}">${o.side === 0 ? "Buy" : "Sell"}</span></td>` +
        `<td class="r num">${fmtUsd(o.price)}</td><td class="r num">${ack ? fmtQty(ack.size) : "-"}</td><td class="r num">${filled === null ? "-" : fmtQty(filled) + (filled > 0n ? " *" : "")}</td>` +
        `<td class="r num">${fmtQty(o.size)}</td><td>${ack && ack.tif === 1 ? "IOC" : "GTC"}</td></tr>`;
    }).join("") + (rows.some(({ o, ack }) => ack && BigInt(ack.size) > BigInt(o.size)) ? '<tr><td colspan="8" class="mut">* partially filled</td></tr>' : "");
  el.querySelectorAll("button[data-cancel]").forEach((b) => { b.disabled = !b.dataset.cancel; b.onclick = () => cancelOne(b.dataset.cancel, b); });
}
async function cancelOne(hash, btn) {
  if (btn.disabled) return;
  btn.disabled = true; btn.textContent = "Cancelling...";
  const t = toast("info", "Cancelling order...", "", { spin: true });
  try {
    if (!session) throw new UserErr("Connect your wallet first.");
    if (!hasDerivedViewKey()) await ensureViewKey();
    if (!sessionLive()) await authorize();
    await session.cancel(hash);
    await new Promise((r) => setTimeout(r, 1500)); await session.poll(); await refreshAccount().catch(() => {});
    t.update("ok", "Cancel requested", `${hash.slice(0, 14)}... Recorded on chain with the next batch (about 15 s).`);
  } catch (e) { const h = human(e); t.update("err", "Cancel failed", h.msg, { details: h.details }); btn.disabled = false; btn.textContent = "Cancel"; }
}
// refresh positions and open orders shortly after a receipt (fill, cancel, ack, reject) arrives
let refreshT = null;
function scheduleRefresh() {
  if (refreshT || !sessionLive()) return;
  refreshT = setTimeout(async () => { refreshT = null; if (ordering) return scheduleRefresh(); if (sessionLive()) await refreshAccount().catch(() => {}); }, 1200);
}
// long lists: show the newest 10, "Show more" adds 20; the box itself scrolls (sticky header, see .scroll)
const LIM = {};
const rowsOf = (el) => (el.id === "log" ? [...el.children] : [...el.querySelectorAll("tr")].filter((r) => r.querySelector("td")));
function limitRows(el, key) {
  const n = LIM[key] ?? 10, rows = rowsOf(el);
  rows.forEach((r, i) => { r.hidden = i >= n; });
  const host = el.closest(".tbl") || el;
  let b = host.nextElementSibling;
  if (!b || !b.classList.contains("more") || b.dataset.k !== key) { b = document.createElement("button"); b.className = "more"; b.dataset.k = key; host.after(b); b.onclick = () => { LIM[key] = (LIM[key] ?? 10) + 20; limitRows(el, key); }; }
  b.hidden = rows.length <= n; b.textContent = `Show more (${rows.length - n} older)`;
}
function renderFills() {
  $("fills").innerHTML = myFills.length ? "<tr><th>time</th><th>side</th><th class=\"r\">size BTC</th><th class=\"r\">price</th></tr>" +
    myFills.slice().reverse().map((f) => `<tr><td>${new Date(f.ts * 1000).toLocaleTimeString()}</td><td><span class="tag ${f.side === 0 ? "buy" : "sell"}">${f.side === 0 ? "Buy" : "Sell"}</span></td><td class="r num">${fmtQty(f.size)}</td><td class="r num">${fmtUsd(f.price)}</td></tr>`).join("") : "";
  limitRows($("fills"), "fills");
}

// ---------- order form: BTC or USDT amount ----------
const unitIsUsdt = () => $("unitUsdt").checked;
const sideVal = () => ($("sideSell").checked ? 1 : 0);
function calcOrder() {
  const side = sideVal(), tif = Number($("tif").value), usdtMode = unitIsUsdt();
  const r = { side, tif, usdtMode };
  const amt = dec($("size").value, usdtMode ? 6 : 8);
  const limit = $("price").value.trim() ? dec($("price").value, 6) : null;
  if ($("price").value.trim() && (limit === null || limit <= 0n)) { r.err = "Limit price must be a number greater than 0."; return r; }
  if (!lastIdx && !limit) { r.err = "Waiting for the index price."; return r; }
  r.convPx = limit ?? BigInt(Math.round(lastIdx)); r.convSrc = limit ? "your limit price" : "the current index price";
  r.orderPx = limit ?? BigInt(Math.round(lastIdx * (side === 0 ? 1.002 : 0.998)));
  if (amt === null || amt <= 0n) { r.err = `Enter an amount greater than 0 ${usdtMode ? "USDT" : "BTC"}.`; return r; }
  r.qty = usdtMode ? (amt * 100000000n) / r.convPx : amt; // BTC e8, rounded down
  r.notional = (r.qty * r.convPx) / 100000000n; r.margin = r.notional / MAX_LEV;
  if (r.qty <= 0n) r.err = usdtMode ? `Amount too small: ${$("size").value.trim()} USDT is less than 0.00000001 BTC at ${fmtUsd(r.convPx)}.` : "Amount too small: it rounds to 0 BTC.";
  return r;
}
function renderPreview(r) {
  const el = $("preview"); el.replaceChildren();
  const line = (k, v) => { const d = document.createElement("div"); const a = document.createElement("span"); a.className = "k"; a.textContent = k; const b = document.createElement("span"); b.className = "num"; b.textContent = v; d.append(a, b); el.append(d); };
  if (r.qty === undefined) return;
  line("Converted at", `${fmtUsd(r.convPx)} (${r.convSrc})`);
  line("Est. quantity", `${fmtQty(r.qty)} BTC${r.usdtMode ? " (rounded down)" : ""}`);
  line("Notional", `${fmtUsd(r.notional)} USDT`);
  line("Required margin", `${fmtUsd(r.margin)} USDT (${MAX_LEV}x)`);
  if (!r.err && lastAccount) {
    const n = afterFill(lastAccount, r.side, r.qty, r.convPx), p = liqPrice(n.balance, n.pos, n.entry);
    line("Liquidation at after order", p === null ? "--" : fmtUsd(Math.round(p)));
  }
  if (!r.err) line("Will send to enclave", `${r.side === 0 ? "BUY" : "SELL"} ${fmtQty(r.qty)} BTC, ${r.tif === 1 ? "IOC" : "GTC"}, limit ${fmtUsd(r.orderPx)}`);
}

// ---------- validation of every form ----------
function setBtn(id, reason, hintId) {
  const b = $(id); if (!isBusy(b)) b.disabled = !!reason;
  if (hintId) $(hintId).textContent = reason || "";
}
function validate() {
  const on = !!session, live = sessionLive();
  const none = "Connect your wallet first.";
  const dAmt = dec($("amt").value, 6), wAmt = dec($("wdamt").value, 6);
  $("amt").setAttribute("aria-invalid", String(on && (dAmt === null || dAmt <= 0n || (walRaw !== null && dAmt > walRaw))));
  setBtn("mint", on ? "" : none, "mintHint");
  setBtn("dep", !on ? none : dAmt === null || dAmt <= 0n ? "Enter an amount greater than 0." : walRaw !== null && dAmt > walRaw ? `More than your wallet balance (${fmtUsd(walRaw)} USDT). Get test funds first.` : "", "depHint");
  setBtn("wd", !on ? none : wAmt === null || wAmt <= 0n ? "Enter an amount greater than 0." : lastAccount && wAmt > BigInt(lastAccount.available) ? `More than your available margin (${fmtUsd(lastAccount.available)} USDT).` : "", "wdHint");
  const o = calcOrder(); renderPreview(o);
  setBtn("place", !on ? none : o.err || "", "placeHint");
  for (const id of ["refresh", "closePos", "cancelAll", "verify", "reauth"]) setBtn(id, on ? "" : "x");
  setBtn("revoke", live ? "" : "x"); setBtn("disconnect", on ? "" : "x");
  if (!isBusy($("connect"))) $("connect").disabled = false;
  // getting-started steps
  const done = { connect: on, funds: on && ((walRaw !== null && walRaw > 0n) || (lastAccount && BigInt(lastAccount.balance) > 0n)), deposit: !!(lastAccount && BigInt(lastAccount.balance) > 0n), trade: myFills.length > 0 };
  let cur = true;
  document.querySelectorAll("#steps li").forEach((li) => { const d = done[li.dataset.step]; li.className = d ? "done" : cur ? "cur" : ""; if (!d) cur = false; });
}

// ---------- enclave events ----------
const seen = new Map();
const terminal = new Set(["fill", "reject", "cancel"]);
const shownIdx = new Set();
function showEvent(ev) {
  // overlapping polls (timer + order wait) can return the same mailbox item twice
  if (ev._i !== undefined) { if (shownIdx.has(ev._i)) return; shownIdx.add(ev._i); }
  const sig = ev._sigOk ? "sig ok" : "SIG INVALID";
  if (ev.orderHash) { // the same receipt can arrive from more than one poll
    const k = ev.orderHash.toLowerCase(), id = `${ev.type}:${ev.seq}:${ev.role || ""}:${ev.size || ""}`, l = seen.get(k) || [];
    if (l.some((e) => e._id === id)) return;
    ev._id = id; seen.set(k, [...l, ev]);
  }
  const quiet = !liveToasts || ordering;
  if (ev.type === "fill") {
    addFill(ev); log(`FILL ${ev.role} ${ev.side === 0 ? "buy" : "sell"} ${fmtQty(ev.size)} BTC @ ${fmtUsd(ev.price)}  pos ${fmtQty(ev.pos)}  (${sig})`, "ok");
    if (!quiet) toast("ok", `Filled: ${ev.side === 0 ? "Buy" : "Sell"} ${fmtQty(ev.size)} BTC`, `at ${fmtUsd(ev.price)} USDT`);
  } else if (ev.type === "ack") log(`ack seq ${ev.seq} ${ev.orderHash.slice(0, 12)}... received by the enclave, margin checked next (${sig})`);
  else if (ev.type === "cancel") { log(`cancel ${ev.orderHash.slice(0, 12)}... ${ev.reason || ""} (${sig})`); if (!quiet) toast("info", "Order cancelled", ev.reason || ""); }
  else if (ev.type === "reject") { log(`REJECT ${ev.orderHash ? ev.orderHash.slice(0, 12) + "... " : ""}order NOT accepted: ${ev.reason}`, "bad"); if (!quiet) toast("err", "Order rejected", human(new Error(ev.reason)).msg, { details: ev.reason }); }
  else if (ev.type === "liquidation") {
    log(`LIQUIDATION ${fmtQty(ev.pos)} BTC closed at avg ${fmtUsd(ev.avgPrice)} (index ${fmtUsd(ev.index)}), penalty ${fmtUsd(ev.penalty)} USDT${ev.insCover !== "0" ? `, insurance fund covered ${fmtUsd(ev.insCover)}` : ""} (${sig})`, "bad");
    if (!quiet) toast("err", "Position liquidated", `Closed at ${fmtUsd(ev.avgPrice)} USDT, index ${fmtUsd(ev.index)}`);
  } else if (ev.type === "revoke") log(`session ${ev.session.slice(0, 10)}... revoked (${sig})`);
  else if (ev.type === "withdraw") log(`withdraw ${fmtUsd(ev.amount)} USDT ${ev.status} (${sig})`, "ok");
  else if (ev.type === "account") renderAccount(ev);
  if (["fill", "cancel", "ack", "reject", "liquidation"].includes(ev.type)) scheduleRefresh();
}
// wait until the enclave answers for one order (fill, reject or cancel; a resting GTC order only needs its ack)
async function awaitOrder(hash, ms, needTerminal) {
  const k = hash.toLowerCase(), t0 = Date.now(); let ackAt = 0;
  while (Date.now() - t0 < ms) {
    const evs = seen.get(k) || [];
    if (!ackAt && evs.some((e) => e.type === "ack")) ackAt = Date.now();
    if (evs.some((e) => e.type === "reject" || e.type === "cancel")) break;
    if (needTerminal ? evs.some((e) => e.type === "fill") && Date.now() - t0 > 2500 : ackAt && Date.now() - ackAt > 1500) break;
    await new Promise((r) => setTimeout(r, 800)); await session.poll();
  }
  return seen.get(k) || [];
}
function orderResult(evs, verb) {
  const rej = evs.find((e) => e.type === "reject"); if (rej) throw new Error(rej.reason);
  const fills = evs.filter((e) => e.type === "fill");
  if (fills.length) {
    const qty = fills.reduce((s, f) => s + BigInt(f.size), 0n), cost = fills.reduce((s, f) => s + BigInt(f.size) * BigInt(f.price), 0n);
    return { title: `${verb} filled`, body: `${fills[0].side === 0 ? "Buy" : "Sell"} filled ${fmtQty(qty)} BTC @ ${fmtUsd(cost / qty)} USDT` };
  }
  const can = evs.find((e) => e.type === "cancel");
  if (can && /insufficient/.test(can.reason || "")) throw new Error(can.reason);
  if (can) return { kind: "warn", title: `${verb} not filled`, body: can.reason || "The order was cancelled by the enclave." };
  return evs.some((e) => e.type === "ack") ? { title: `${verb} accepted`, body: "Resting hidden in the enclave." } : { title: `${verb} sent`, body: "The enclave receipt is still pending." };
}

// ---------- chart ----------
const IV_SEC = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600 };
let iv = localStorage.getItem("dp-iv") || "1m", chart, series, myFills = [];
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const chartColors = () => ({ layout: { background: { color: css("--card") }, textColor: css("--mut") }, grid: { vertLines: { color: css("--line") }, horzLines: { color: css("--line") } }, rightPriceScale: { borderColor: css("--line") }, timeScale: { borderColor: css("--line"), timeVisible: true } });
const fillKey = () => `dp-fills-${cfg.chainId}-${cfg.vault}-${addr}`.toLowerCase();
// one marker per bar and side (text is only a count), details in a hover/tap box
let barGroups = new Map();
function drawMarkers() {
  if (!series) return;
  const sec = IV_SEC[iv];
  barGroups = new Map();
  for (const f of myFills) {
    const t = Math.floor(f.ts / sec) * sec, k = `${t}:${f.side}`;
    if (!barGroups.has(k)) barGroups.set(k, { time: t, side: f.side, fills: [] });
    barGroups.get(k).fills.push(f);
  }
  series.setMarkers([...barGroups.values()].sort((a, b) => a.time - b.time || a.side - b.side).map((g) => ({
    time: g.time, position: g.side === 0 ? "belowBar" : "aboveBar", shape: g.side === 0 ? "arrowUp" : "arrowDown",
    color: g.side === 0 ? css("--ok") : css("--bad"), text: g.fills.length > 1 ? `${g.side === 0 ? "B" : "S"}x${g.fills.length}` : "" })));
}
function showFillTip(param) {
  const tip = $("fillTip");
  const gs = param && param.time !== undefined ? [0, 1].map((sd) => barGroups.get(`${param.time}:${sd}`)).filter(Boolean) : [];
  if (!gs.length) { tip.hidden = true; return; }
  tip.replaceChildren(...gs.flatMap((g) => g.fills).sort((a, b) => a.ts - b.ts).map((f) => {
    const d = document.createElement("div");
    d.textContent = `${new Date(f.ts * 1000).toLocaleTimeString()}  ${f.side === 0 ? "Buy" : "Sell"} ${fmtQty(f.size)} BTC @ ${fmtUsd(f.price)}`;
    return d;
  }));
  tip.hidden = false;
}
function addFill(ev) {
  const k = `${ev.orderHash}:${ev.seq}:${ev.role}`;
  if (myFills.some((f) => f.k === k)) return;
  myFills.push({ k, ts: Number(ev.ts), side: ev.side, price: ev.price, size: ev.size });
  localStorage.setItem(fillKey(), JSON.stringify(myFills.slice(-200))); drawMarkers(); renderFills();
}
function setupChart() {
  if (chart || !window.LightweightCharts) return;
  chart = LightweightCharts.createChart($("chart"), { ...chartColors(), autoSize: true });
  series = chart.addCandlestickSeries();
  chart.subscribeCrosshairMove(showFillTip); // a tap moves the crosshair too, so this also works on touch screens
  document.querySelectorAll("[data-iv]").forEach((b) => b.addEventListener("click", () => { iv = b.dataset.iv; localStorage.setItem("dp-iv", iv); $("fillTip").hidden = true; loadBars(); }));
  loadBars();
}
$("theme").addEventListener("click", () => { const t = document.documentElement.dataset.theme === "light" ? "dark" : "light"; document.documentElement.dataset.theme = t; localStorage.setItem("dp-theme", t); if (chart) { chart.applyOptions(chartColors()); drawMarkers(); } });
let liqLine = null, liqPx = null;
function drawLiqLine(p) {
  if (!series) return;
  liqPx = p === null ? null : p / 1e6;
  series.applyOptions({ autoscaleInfoProvider: (base) => { const r = base(); if (r && liqPx !== null) { r.priceRange.minValue = Math.min(r.priceRange.minValue, liqPx); r.priceRange.maxValue = Math.max(r.priceRange.maxValue, liqPx); } return r; } });
  if (liqLine) { series.removePriceLine(liqLine); liqLine = null; }
  if (p !== null) liqLine = series.createPriceLine({ price: p / 1e6, color: css("--bad") || "#f85149", lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: true, title: "Liquidation" });
}
const toBar = (b) => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c });
async function loadBars(full = true) {
  if (!chart) return;
  document.querySelectorAll("[data-iv]").forEach((b) => b.classList.toggle("on", b.dataset.iv === iv));
  try {
    const j = await api(`/api/klines?interval=${iv}&limit=${full ? 500 : 1}`);
    if (j.interval !== iv) return; // user switched while the request was in flight
    if (full) { series.setData(j.bars.map(toBar)); chart.timeScale().fitContent(); drawMarkers(); } else j.bars.forEach((b) => series.update(toBar(b)));
    $("chartNote").textContent = j.bars.length ? `${iv} bars, source: ${j.indexSource}` : "no data yet";
  } catch (e) { $("chartNote").textContent = "chart: " + e.message; }
}
document.documentElement.dataset.theme = localStorage.getItem("dp-theme") || (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
setupChart();
setInterval(() => loadBars(false), 3000);

// ---------- on-chain blobs (settleBatch calldata) ----------
const vaultIface = new ethers.Interface(["function settleBatch(uint256,bytes32,bytes32,uint256,(address user,uint256 amount)[],bytes,bytes)",
  "event BatchSettled(uint256 indexed batchId, bytes32 prevRoot, bytes32 newRoot, bytes32 blobHash, uint256 depositsProcessed, uint256 withdrawals)"]);
const blobCache = new Map(); // batchId -> {blob, hashOk, tx}; only the chain is read, the host blob endpoint is not used
async function chainBatch(b) {
  if (blobCache.has(b.batchId)) return blobCache.get(b.batchId);
  const [tx, rc] = await Promise.all([provider.getTransaction(b.tx), provider.getTransactionReceipt(b.tx)]);
  if (!tx || !rc || rc.status !== 1) return null;
  // the blobHash to compare with is the one the Vault emitted on chain, not the host's copy
  const ev = rc.logs.filter((l) => l.address.toLowerCase() === cfg.vault.toLowerCase()).map((l) => { try { return vaultIface.parseLog(l); } catch { return null; } }).find((x) => x && x.name === "BatchSettled");
  if (!ev || ev.args.batchId.toString() !== String(b.batchId)) return null;
  const blob = ethers.getBytes(vaultIface.decodeFunctionData("settleBatch", tx.data)[5]);
  const r = { blob: parseBlob(blob), bytes: blob, hashOk: ethers.keccak256(blob) === ev.args.blobHash, tx: b.tx };
  r.blob.length = blob.length;
  blobCache.set(b.batchId, r);
  return r;
}
let chainEvents = [], scannedFor = "", scanned = new Set(), scanning = false;
async function scanChainEvents() {
  if (!session || !provider || scanning) return;
  const who = `${addr}:${ethers.hexlify(session.reply.pk)}`;
  if (who !== scannedFor) { chainEvents = []; scanned = new Set(); scannedFor = who; }
  scanning = true;
  try {
    for (const b of lastBatches.filter((x) => x.tx && !scanned.has(x.batchId)).slice(0, 20)) {
      const oc = await chainBatch(b).catch(() => null);
      if (!oc) continue;
      scanned.add(b.batchId);
      for (const e of openMyEvents(oc.blob, session.reply.sk, cfg.encPubkey, b.batchId)) chainEvents.push({ ...e.ev, batchId: b.batchId, tx: b.tx, hashOk: oc.hashOk });
    }
  } finally { scanning = false; }
  renderChainEvents();
}
const EVF = { all: ["ack", "fill", "cancel", "reject", "withdraw", "liquidation"], orders: ["ack", "reject"], fills: ["fill"], liquidations: ["liquidation"], cancels: ["cancel"], withdrawals: ["withdraw"] };
function renderChainEvents() {
  const el = $("chainEvents");
  const rows = chainEvents.filter((e) => EVF[$("evFilter").value].includes(e.type)).sort((a, b) => Number(b.batchId) - Number(a.batchId) || Number(b.seq) - Number(a.seq)).slice(0, 500);
  el.replaceChildren();
  if (!rows.length) { limitRows(el, "chain"); return; }
  const acks = new Map(chainEvents.filter((e) => e.type === "ack" && e.orderHash).map((e) => [e.orderHash.toLowerCase(), e]));
  const head = document.createElement("tr");
  for (const h of ["time", "event", "side", "size BTC", "limit / fill price", "batch"]) { const th = document.createElement("th"); th.textContent = h; head.append(th); }
  el.append(head);
  for (let e of rows) {
    if (e.type === "cancel" && e.orderHash && e.side === undefined) { const k = acks.get(e.orderHash.toLowerCase()); if (k) e = { ...e, side: k.side, size: e.unfilled || k.size, price: k.price }; }
    const tr = document.createElement("tr");
    const cell = (t, cls) => { const td = document.createElement("td"); td.textContent = t; if (cls) td.className = cls; tr.append(td); return td; };
    cell(e.ts ? new Date(Number(e.ts) * 1000).toLocaleTimeString() : "");
    if (e.type === "liquidation") e = { ...e, side: BigInt(e.pos) > 0n ? 1 : 0, size: String(BigInt(e.pos) < 0n ? -BigInt(e.pos) : BigInt(e.pos)), price: e.avgPrice };
    cell(e.type === "liquidation" ? `LIQUIDATION (index ${fmtUsd(e.index)}, penalty ${fmtUsd(e.penalty)}${e.insCover !== "0" ? `, insurance covered ${fmtUsd(e.insCover)}` : ""})` : e.type === "ack" ? "order (limit)" : e.type === "fill" ? `fill (${e.role}, fill price)` : e.type === "withdraw" ? `withdraw ${fmtUsd(e.amount)} USDT (${String(e.status || "").replace(/_/g, " ")})` : e.type === "cancel" ? (e.ok === false ? "cancel (not found)" : e.reason ? `cancel: ${e.reason}` : "cancel (by you)") : `reject: ${e.reason || ""}`);
    cell(e.side === 0 ? "Buy" : e.side === 1 ? "Sell" : "");
    cell(e.size ? fmtQty(e.size) : "", "r num");
    cell(e.price ? fmtUsd(e.price) : "", "r num");
    const td = cell(""), tag = document.createElement("span"); tag.className = "tag"; tag.textContent = e.hashOk ? "on-chain" : "HASH MISMATCH";
    const u = txUrl(e.tx), a = document.createElement(u ? "a" : "span"); a.textContent = ` #${e.batchId}`; if (u) { a.href = u; a.target = "_blank"; a.rel = "noopener"; }
    td.append(tag, a);
    el.append(tr);
  }
  limitRows(el, "chain");
}
$("evFilter").addEventListener("change", () => { LIM.chain = 10; renderChainEvents(); });

// ---------- withdraw status: requested -> queued -> paid ----------
let wd = null; // { amount: BigInt, doneTx: Set of batch ids already paid when requested }
function setWdStatus(text, tx) {
  const el = $("wdStatus"); el.replaceChildren(document.createTextNode(text));
  if (tx && txUrl(tx)) { const a = document.createElement("a"); a.href = txUrl(tx); a.target = "_blank"; a.rel = "noopener"; a.textContent = " " + short(tx); el.append(a); }
}
function checkWithdrawPaid() {
  if (!wd || !addr) return;
  const b = lastBatches.find((x) => x.tx && !wd.skip.has(x.batchId) && x.withdrawals.some((w) => w.user.toLowerCase() === addr.toLowerCase() && BigInt(w.amount) === wd.amount));
  if (!b) return;
  const amt = wd.amount; wd = null;
  setWdStatus(`Paid: ${fmtUsd(amt)} USDT sent to your wallet in batch ${b.batchId}.`, b.tx);
  toast("ok", "Withdrawal paid", `${fmtUsd(amt)} USDT arrived in your wallet (batch ${b.batchId}).`, { tx: b.tx });
  tick();
}

// ---------- handlers ----------
const handlers = {
  connect: act("connect", "Connecting", "Connect failed", async (ctx) => {
    localStorage.removeItem("dp-disconnected"); ctx.step("Waiting for your wallet");
    await init(true);
    await ensureViewKey(ctx);
    if (!sessionLive()) await authorize(ctx);
    scanChainEvents().catch(() => {});
    refreshAccount().catch(() => {});
    return { title: "Wallet connected", body: short(addr) };
  }),
  disconnect: act("disconnect", "Disconnecting", "Disconnect failed", async () => { localStorage.setItem("dp-disconnected", "1"); resetUi(); return "Disconnected"; }),
  revoke: act("revoke", "Revoking", "Revoke failed", revokeSession),
  reauth: act("reauth", "Authorizing", "Authorization failed", (ctx) => authorize(ctx)),
  mint: act("mint", "Requesting funds", "Faucet failed", async (ctx) => {
    ctx.step("The relayer pays the gas and sends you test USDT (and a little tBNB if you have none)");
    const r = await api("/api/faucet", { method: "POST", body: JSON.stringify({ address: addr }) });
    log(`faucet done: ${fmtUsd(r.usdt)} USDT${r.bnbTx ? " + tBNB for gas" : ""}`, "ok"); await tick();
    return { title: "Test funds received", body: `${fmtUsd(r.usdt)} USDT${r.bnbTx ? " + tBNB for gas" : ""}. Next: deposit to the Vault.` };
  }),
  dep: act("dep", "Depositing", "Deposit failed", async (ctx) => {
    const amt = dec($("amt").value, 6); if (amt === null || amt <= 0n) throw new UserErr("Enter an amount greater than 0.");
    if ((await usdt.balanceOf(addr)) < amt) throw new UserErr("Not enough USDT in your wallet. Use \"Get test funds\" first.");
    if ((await provider.getBalance(addr)) < 200000000000000n) throw new UserErr("Not enough tBNB to pay gas. Use \"Get test funds\" first.");
    const before = lastAccount ? BigInt(lastAccount.balance) : 0n;
    if ((await usdt.allowance(addr, cfg.vault)) < amt) { // one approval covers all later deposits
      ctx.step("Step 1 of 2: approve USDT, confirm in your wallet", { label: "Approve in wallet..." });
      const a = await usdt.approve(cfg.vault, ethers.MaxUint256);
      ctx.step("Approval submitted, waiting for confirmation", { tx: a.hash, label: "Approving..." }); await waitTx(a);
    }
    ctx.step("Confirm the deposit in your wallet", { label: "Confirm in wallet..." });
    const tx = await vault.deposit(amt); log("deposit tx " + tx.hash);
    ctx.step("Deposit submitted, waiting for confirmation", { tx: tx.hash, label: "Confirming..." }); await waitTx(tx);
    log("deposit mined; waiting for the enclave to credit it", "ok");
    let credited = false;
    if (sessionLive()) {
      ctx.step("Confirmed on chain. Waiting for the enclave to credit it", { tx: tx.hash, label: "Crediting..." });
      for (let i = 0; i < 25 && !credited; i++) { await new Promise((r) => setTimeout(r, 3000)); const a = await refreshAccount().catch(() => null); credited = !!a && BigInt(a.balance) >= before + amt; }
    }
    await tick();
    return credited ? { title: "Deposit credited", body: `${fmtUsd(amt)} USDT is now in your Vault balance.`, tx: tx.hash }
      : { kind: "warn", title: "Deposit confirmed", body: "The enclave has not credited it yet. Your balance updates automatically.", tx: tx.hash };
  }),
  place: act("place", "Sending order", "Order failed", async (ctx) => {
    const o = calcOrder(); if (o.err) throw new UserErr(o.err);
    ctx.step("Signing with the session key and encrypting");
    ordering = true;
    try {
      const r = await session.order({ side: o.side, price: o.orderPx, size: o.qty, tif: o.tif });
      log(`order sent (ciphertext only), seq ${r.seq}, hash ${r.orderHash.slice(0, 14)}...`);
      ctx.step(`Sent to the enclave: ${o.side === 0 ? "BUY" : "SELL"} ${fmtQty(o.qty)} BTC. Waiting for the receipt`);
      const res = orderResult(await awaitOrder(r.orderHash, o.tif === 1 ? 20000 : 8000, o.tif === 1), "Order");
      refreshAccount().catch(() => {}); return res;
    } finally { ordering = false; }
  }),
  refresh: act("refresh", "Querying", "Query failed", async () => { await refreshAccount(); return "Account updated"; }),
  closePos: act("closePos", "Closing position", "Close failed", async (ctx) => {
    const a = await refreshAccount(); const p = BigInt(a.pos);
    if (p === 0n) return { kind: "info", title: "No open position", body: "Nothing to close." };
    const side = p > 0n ? 1 : 0; // sell to close a long, buy to close a short
    const px = BigInt(Math.round(lastIdx * (side === 0 ? 1.005 : 0.995)));
    ctx.step(`Sending IOC ${side === 0 ? "buy" : "sell"} ${fmtQty(p > 0n ? p : -p)} BTC`);
    ordering = true;
    try {
      const r = await session.order({ side, price: px, size: p > 0n ? p : -p, tif: 1 });
      log(`close position: IOC ${side === 0 ? "buy" : "sell"} ${fmtQty(p > 0n ? p : -p)} BTC sent, hash ${r.orderHash.slice(0, 14)}...`);
      const res = orderResult(await awaitOrder(r.orderHash, 20000, true), "Close order"); refreshAccount().catch(() => {}); return res;
    } finally { ordering = false; }
  }),
  cancelAll: act("cancelAll", "Cancelling", "Cancel failed", async (ctx) => {
    const a = await refreshAccount();
    if (!a.openOrders.length) return { kind: "info", title: "No resting orders", body: "Nothing to cancel." };
    ctx.step(`Cancelling ${a.openOrders.length} order(s)`);
    let ok = 0, bad = 0;
    for (const o of a.openOrders) { try { await session.cancel(o.orderHash); ok++; } catch (e) { bad++; log(`ERROR cancel ${String(o.orderHash).slice(0, 12)}...: ${human(e).msg}`, "bad"); } }
    await new Promise((r) => setTimeout(r, 1500)); await session.poll(); await refreshAccount().catch(() => {});
    return { kind: bad ? "warn" : "ok", title: `${ok} cancelled / ${bad} failed`, body: "Recorded on chain with the next batch (about 15 s)." };
  }),
  rfq: act("rfq", "Asking", "RFQ failed", async () => {
    const sz = dec($("rfqSize").value, 8); if (sz === null || sz <= 0n) throw new UserErr("Enter an RFQ size greater than 0.");
    const r = await api("/api/rfq", { method: "POST", body: JSON.stringify({ side: Number($("rfqSide").value), size: String(sz) }) });
    const ok = verifySigned(r, cfg.signer), ans = JSON.parse(r.payload).answer;
    $("rfqAns").textContent = ans + (ok ? " (signed)" : " (BAD SIG)");
    return ok ? { title: "RFQ answered", body: `Liquidity: ${ans} (enclave-signed)` } : { kind: "err", title: "RFQ signature invalid", body: "Do not trust this answer." };
  }),
  wd: act("wd", "Withdrawing", "Withdraw failed", async (ctx) => {
    const amt = dec($("wdamt").value, 6); if (amt === null || amt <= 0n) throw new UserErr("Enter an amount greater than 0.");
    ctx.step("Signing with the session key and sending to the enclave");
    const skip = new Set(lastBatches.filter((x) => x.tx).map((x) => x.batchId));
    await session.withdraw(amt);
    wd = { amount: amt, skip };
    setWdStatus(`Queued: ${fmtUsd(amt)} USDT will be paid in the next batch (about 15 s).`);
    log("withdraw request sent"); refreshAccount().catch(() => {});
    return { title: "Withdrawal queued", body: `${fmtUsd(amt)} USDT will be paid to your wallet in the next batch.` };
  }),
  att: act("att", "Fetching", "Attestation failed", async () => {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const a = await api("/api/attestation?nonce=" + nonce);
    $("attOut").innerHTML = (a.mock ? `<div class="warn">MOCK attestation: the enclave runs with --dev. No Nitro signature exists.</div>` : "") +
      `PCR0: ${esc(a.pcr0_hex)}<br>signer: ${esc(a.signer_address)}<br>enc pubkey: ${esc(a.enc_pubkey_hex)}<br>nonce: ${nonce}<br>document: ${esc(a.doc_b64.length)} bytes (base64)<br>` +
      (a.mock ? "" : `<span class="ok">REAL Nitro attestation (mock:false), NSM document from /dev/nsm</span><br>`) + `<span class="mut">full COSE chain verified by script:</span><br>node scripts/verify-attestation.js --host ${location.origin}`;
    return a.mock ? { kind: "warn", title: "Mock attestation", body: "The enclave runs in --dev mode." } : "Attestation fetched";
  }),
  verify: act("verify", "Verifying", "Verification failed", async () => {
    const a = await refreshAccount(); const c = a.committed;
    if (!c) { $("verifyOut").textContent = "no committed batch contains this account yet (wait up to ~15 s after a state change)"; return { kind: "warn", title: "Nothing to verify yet", body: "No committed batch contains your account. Try again in ~15 s." }; }
    const root = await vault.stateRoot();
    const leaf = leafHash(addr, BigInt(c.balance), BigInt(c.pos), BigInt(c.entry), c.salt);
    const leafOk = leaf.toLowerCase() === c.leaf.toLowerCase();
    const rootOk = root.toLowerCase() === c.root.toLowerCase();
    const proofOk = verifyProof(leaf, c.proof, root);
    if (!rootOk) { // the enclave already built this batch but the relayer's tx is not mined yet
      $("verifyOut").innerHTML = `leaf recomputed locally: <span class="${leafOk ? "ok" : "bad"}">${leafOk}</span><br><span class="mut">batch ${esc(c.batchId)} pending on chain (Vault.stateRoot is still ${root.slice(0, 18)}...), retry in ~10 s</span>`;
      return { kind: "warn", title: "Batch not on chain yet", body: `Batch ${c.batchId} is pending. Retry in ~10 s.` };
    }
    verifiedBatch = c.batchId; renderAccount(a);
    $("verifyOut").innerHTML = `<b>Verified: batch ${esc(c.batchId)}</b> (latest batch that changed your account)<br>leaf recomputed locally: <span class="${leafOk ? "ok" : "bad"}">${leafOk}</span><br>enclave root equals Vault.stateRoot: <span class="${rootOk ? "ok" : "bad"}">${rootOk}</span> (${root.slice(0, 18)}...)<br>Merkle proof against on-chain root: <span class="${proofOk ? "ok" : "bad"}">${proofOk}</span><br>batch ${esc(c.batchId)}: balance ${fmtUsd(c.balance)}, position ${fmtBtc(c.pos)}`;
    // my account entry is in the last batch in which my account changed (later batches may only carry other accounts or events)
    let oc = null, mine = null, inBatch = null;
    for (const b of lastBatches.filter((x) => x.tx && Number(x.batchId) <= Number(c.batchId)).sort((x, y) => Number(y.batchId) - Number(x.batchId)).slice(0, 30)) {
      const r = await chainBatch(b).catch(() => null);
      if (!r) continue;
      const m = openMyEntry(r.blob, session.reply.sk, cfg.encPubkey, b.batchId);
      if (m) { oc = r; mine = m; inBatch = b.batchId; break; }
    }
    if (!oc) $("verifyOut").innerHTML += `<br><span class="mut">no account entry for this browser's key in the recent settleBatch calldata yet (retry in ~15 s)</span>`;
    else {
      const entryOk = leafHash(addr, BigInt(mine.balance), BigInt(mine.pos), BigInt(mine.entry), mine.salt).toLowerCase() === c.leaf.toLowerCase();
      $("verifyOut").innerHTML += `<br>blob of batch ${esc(inBatch)} read from settleBatch calldata (${oc.blob.length} bytes), keccak equals on-chain blobHash: <span class="${oc.hashOk ? "ok" : "bad"}">${oc.hashOk}</span>` +
        `<br>my account entry found by my tag, decrypted, leaf recomputed: <span class="${entryOk ? "ok" : "bad"}">${entryOk}</span>`;
      await scanChainEvents();
      const evB = chainEvents.filter((e) => e.batchId === c.batchId).length, all = chainEvents.length, bs = new Set(chainEvents.map((e) => e.batchId)).size;
      $("verifyOut").innerHTML += `<br>my order events on chain: ${all} decrypted from ${bs} batch(es) of calldata${evB ? `, ${evB} in batch ${esc(c.batchId)}` : ""}`;
    }
    return leafOk && proofOk ? { title: "Balance verified", body: `Merkle proof matches the on-chain root (batch ${c.batchId}).` } : { kind: "err", title: "Verification FAILED", body: "Your balance does not match the on-chain root." };
  }),
};
for (const [k, fn] of Object.entries(handlers)) $(k).addEventListener("click", fn);
for (const id of ["amt", "wdamt", "size", "price", "tif", "sideBuy", "sideSell", "unitBtc", "unitUsdt"]) $(id).addEventListener("input", validate);
$("unitUsdt").addEventListener("change", () => { $("size").value = unitIsUsdt() ? "1000" : "0.01"; validate(); });
$("unitBtc").addEventListener("change", () => { $("size").value = "0.01"; validate(); });
$("acct").dataset.empty = ""; $("fills").dataset.empty = "No fills yet."; $("batches").dataset.empty = "No batches yet."; $("chainEvents").dataset.empty = "No order events of yours found on chain yet."; $("log").dataset.empty = "No activity yet.";
renderAccount(null); renderFills(); validate();
loadCfg().then(tick).catch(() => {});
if (window.ethereum && !localStorage.getItem("dp-disconnected")) init(false).then(() => sessionLive() && refreshAccount().catch(() => {})).catch((e) => log("restore failed: " + (e.shortMessage || e.message), "bad"));
if (window.ethereum && window.ethereum.on) {
  const again = () => { if (!localStorage.getItem("dp-disconnected")) init(false).catch(() => {}); };
  window.ethereum.on("accountsChanged", again); window.ethereum.on("chainChanged", again);
}
setInterval(() => { if (!session) tick(); }, 5000);
