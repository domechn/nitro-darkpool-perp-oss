// Shared client crypto for host, mm, tests and the frontend bundle (see scripts/sync-client.sh).
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { chacha20poly1305 } from "@noble/ciphers/chacha";
import { randomBytes } from "@noble/hashes/utils";
import { TypedDataEncoder, AbiCoder, keccak256, getBytes, hexlify, recoverAddress, toUtf8Bytes, concat, Wallet, Signature } from "ethers";

const INFO = new TextEncoder().encode("darkpool-ecies-v1");
const VIEWKEY_INFO = new TextEncoder().encode("darkpool-viewkey-v1");
const unhex = (h) => getBytes(h.startsWith("0x") ? h : "0x" + h);
const hex = (b) => Buffer_hex(b);
function Buffer_hex(b) { return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); }

export const TYPES = {
  Order: [
    { name: "trader", type: "address" }, { name: "side", type: "uint8" }, { name: "price", type: "uint256" },
    { name: "size", type: "uint256" }, { name: "tif", type: "uint8" }, { name: "nonce", type: "uint256" },
  ],
  Cancel: [{ name: "trader", type: "address" }, { name: "orderHash", type: "bytes32" }, { name: "nonce", type: "uint256" }],
  Withdraw: [{ name: "trader", type: "address" }, { name: "amount", type: "uint256" }, { name: "nonce", type: "uint256" }],
  Query: [{ name: "trader", type: "address" }, { name: "nonce", type: "uint256" }],
  Authorize: [{ name: "trader", type: "address" }, { name: "session", type: "address" }, { name: "expiry", type: "uint256" }],
  Revoke: [{ name: "trader", type: "address" }, { name: "session", type: "address" }, { name: "nonce", type: "uint256" }],
  ViewKey: [{ name: "trader", type: "address" }, { name: "version", type: "uint256" }],
};

export const domain = (chainId, vault) => ({ name: "DarkPoolPerp", version: "1", chainId: Number(chainId), verifyingContract: vault });

// ---- on-chain batch blob (settleBatch calldata) ----
// 0x01 || batchId(8) || nAcc(4) || nEv(4) || accCtLen(2) || evCtLen(2) || nAcc x (tag(32)||ct) || nEv x (tag(32)||ct), each section sorted by tag.
const be = (n, len) => { const b = new Uint8Array(len); let v = BigInt(n); for (let i = len - 1; i >= 0; i--, v >>= 8n) b[i] = Number(v & 255n); return b; };
const ecdh = (replySk, encPk) => x25519.getSharedSecret(replySk, encPk);
/** Per-batch pseudonym of a trader's account entry: only the enclave (enc sk x rpk) and the holder of the reply key can compute it. */
export const blobTag = (replySk, encPk, batchId) => keccak256(concat([ecdh(replySk, encPk), be(batchId, 8), toUtf8Bytes("darkpool-blob-tag-v1")]));
/** Tag of the trader's i-th event in a batch (i = 0, 1, 2, ...). */
export const eventTag = (replySk, encPk, batchId, i) => keccak256(concat([ecdh(replySk, encPk), be(batchId, 8), be(i, 4), toUtf8Bytes("darkpool-event-tag-v1")]));
/** Parse a settleBatch blob (bytes or 0x hex): {batchId, accounts:[{tag, ct}], events:[{tag, ct}]}. Throws on a malformed blob. */
export function parseBlob(blob) {
  const b = typeof blob === "string" ? unhex(blob) : blob;
  if (b.length < 21 || b[0] !== 1) throw new Error("bad blob");
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  const nAcc = dv.getUint32(9), nEv = dv.getUint32(13), aw = 32 + dv.getUint16(17), ew = 32 + dv.getUint16(19);
  if (21 + nAcc * aw + nEv * ew !== b.length) throw new Error("bad blob length");
  const rd = (o, n, w) => Array.from({ length: n }, (_, i) => ({ tag: "0x" + hex(b.slice(o + i * w, o + i * w + 32)), ct: b.slice(o + i * w + 32, o + (i + 1) * w) }));
  return { batchId: dv.getBigUint64(1), accounts: rd(21, nAcc, aw), events: rd(21 + nAcc * aw, nEv, ew) };
}
const openJson = (sk, ct) => JSON.parse(new TextDecoder().decode(eciesDecrypt(sk, ct)));
const asParsed = (blob) => (typeof blob === "string" || blob instanceof Uint8Array ? parseBlob(blob) : blob);
/** My account entry in a blob ({trader,balance,pos,entry,salt,...}) or null. */
export function openMyEntry(blob, replySk, encPubHex, batchId) {
  const p = asParsed(blob);
  if (p.batchId !== BigInt(batchId)) throw new Error("blob batchId mismatch");
  const tag = blobTag(replySk, unhex(encPubHex), batchId);
  const e = p.accounts.find((x) => x.tag === tag);
  return e ? openJson(replySk, e.ct) : null;
}
/** My events of a batch, in order: [{batchId, i, ev}] (ev = the receipt payload). Scans i = 0.. until a tag is missing. */
export function openMyEvents(blob, replySk, encPubHex, batchId) {
  const p = asParsed(blob);
  if (p.batchId !== BigInt(batchId)) throw new Error("blob batchId mismatch");
  const byTag = new Map(p.events.map((x) => [x.tag, x.ct])), out = [];
  for (let i = 0; ; i++) {
    const ct = byTag.get(eventTag(replySk, unhex(encPubHex), batchId, i));
    if (!ct) return out;
    out.push(openJson(replySk, ct));
  }
}

export function newKeypair() {
  const sk = randomBytes(32);
  return { sk, pk: x25519.getPublicKey(sk) };
}
export const pkOf = (sk) => x25519.getPublicKey(sk);

/** blob = epk(32) || nonce(12) || ct||tag ; returns Uint8Array. esk/nonce injectable for vectors. */
export function eciesEncrypt(recipientPk, plaintext, esk = randomBytes(32), nonce = randomBytes(12)) {
  const epk = x25519.getPublicKey(esk);
  const shared = x25519.getSharedSecret(esk, recipientPk);
  const key = hkdf(sha256, shared, undefined, INFO, 32);
  const ct = chacha20poly1305(key, nonce).encrypt(plaintext);
  const out = new Uint8Array(32 + 12 + ct.length);
  out.set(epk, 0); out.set(nonce, 32); out.set(ct, 44);
  return out;
}

export function eciesDecrypt(sk, blob) {
  const epk = blob.slice(0, 32), nonce = blob.slice(32, 44), ct = blob.slice(44);
  const key = hkdf(sha256, x25519.getSharedSecret(sk, epk), undefined, INFO, 32);
  return chacha20poly1305(key, nonce).decrypt(ct);
}

export const orderDigest = (dom, o) => TypedDataEncoder.hash(dom, { Order: TYPES.Order }, o);

/** Build an encrypted envelope (hex) for the enclave. signer is an ethers Signer; replyPk is our X25519 reply pubkey. */
export async function buildEnvelope(signer, dom, encPubHex, replyPk, kind, msg, auth) {
  const typeName = { order: "Order", cancel: "Cancel", withdraw: "Withdraw", query: "Query", revoke: "Revoke" }[kind];
  const sig = await signer.signTypedData(dom, { [typeName]: TYPES[typeName] }, msg);
  // auth (optional): the trader's Authorize signature; then `signer` is the session key, not the wallet
  const pt = JSON.stringify({ kind, rpk: "0x" + hex(replyPk), sig, ...(auth ? { auth } : {}), [kind]: msg });
  const blob = eciesEncrypt(unhex(encPubHex), new TextEncoder().encode(pt));
  return { envelope: "0x" + hex(blob), orderHash: kind === "order" ? orderDigest(dom, msg) : undefined };
}

/** The wallet signs this once; it lets `sessionAddr` sign orders/cancels/withdraws/queries for the wallet until `expiry` (unix s). Returns the auth object carried in envelopes. */
export async function authorizeSession(walletSigner, dom, sessionAddr, expiry) {
  const trader = await walletSigner.getAddress();
  const sig = await walletSigner.signTypedData(dom, { Authorize: TYPES.Authorize }, { trader, session: sessionAddr, expiry });
  return { session: sessionAddr, expiry, sig };
}

/** Deterministically derive the trader's X25519 view/reply keypair from a fixed EIP-712 wallet signature (RFC 6979).
 * Bound to (chainId, vault, trader, version), so switching browsers or clearing cache recovers the exact same key. */
export async function deriveViewKey(walletSigner, dom, version = 1) {
  const trader = await walletSigner.getAddress();
  const msg = { trader, version };
  const sig = await walletSigner.signTypedData(dom, { ViewKey: TYPES.ViewKey }, msg);
  const canon = Signature.from(sig).serialized;
  const digest = TypedDataEncoder.hash(dom, { ViewKey: TYPES.ViewKey }, msg);
  if (recoverAddress(digest, canon).toLowerCase() !== trader.toLowerCase()) throw new Error("view key signature mismatch");
  const sk = hkdf(sha256, unhex(canon), undefined, VIEWKEY_INFO, 32);
  return { sk, pk: x25519.getPublicKey(sk) };
}

/** Decrypt a mailbox item; verifies the enclave signature against the expected signer address. */
export function openReceipt(replySk, ctHex, expectedSigner) {
  const pt = new TextDecoder().decode(eciesDecrypt(replySk, unhex(ctHex)));
  const r = JSON.parse(pt);
  const ok = verifySigned(r, expectedSigner);
  return { ...JSON.parse(r.payload), _sigOk: ok };
}

export function verifySigned(r, expectedSigner) {
  try {
    const rec = recoverAddress(keccak256(toUtf8Bytes(r.payload)), r.sig);
    return rec.toLowerCase() === expectedSigner.toLowerCase();
  } catch { return false; }
}

const coder = AbiCoder.defaultAbiCoder();
export const leafHash = (trader, balance, pos, entry, salt) =>
  keccak256(coder.encode(["address", "int256", "int256", "uint256", "bytes32"], [trader, balance, pos, entry, salt]));
const hashPair = (a, b) => (BigInt(a) <= BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));
export function verifyProof(leaf, proof, root) {
  let h = leaf;
  for (const p of proof) h = hashPair(h, p);
  return h.toLowerCase() === root.toLowerCase();
}

export const batchDigest = (chainId, vault, b) =>
  keccak256(coder.encode(
    ["uint256", "address", "uint256", "bytes32", "bytes32", "bytes32", "uint256", "tuple(address,uint256)[]"],
    [chainId, vault, b.batchId, b.prevRoot, b.newRoot, b.blobHash, b.depositsProcessed, b.withdrawals.map((w) => [w.user, w.amount])]));

export { Wallet, hex, unhex };

export { ethers } from "ethers";

/** Talks to the (untrusted) host over HTTP. Everything sensitive is an ECIES envelope or an encrypted mailbox item. */
export class Session {
  constructor(signer, hostUrl, cfg) {
    this.signer = signer; this.host = hostUrl.replace(/\/$/, ""); this.cfg = cfg;
    this.dom = domain(cfg.chainId, cfg.vault);
    this.reply = newKeypair();
    this.after = 0; this.events = []; this.nonceSeq = 0;
    this.sess = null; this.auth = null; // session key (an ethers Wallet) + the wallet's Authorize signature; when set, no wallet popups
  }
  useSession(sessWallet, auth) { this.sess = sessWallet; this.auth = auth; }
  clearSession() { this.sess = null; this.auth = null; }
  async address() { return this.signer.getAddress(); }
  nextNonce() { return Date.now() * 1000 + (this.nonceSeq++ % 1000); }
  async _post(path, body) {
    const r = await fetch(this.host + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  async _get(path) {
    const r = await fetch(this.host + path);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  }
  async send(kind, msg) {
    const { envelope, orderHash } = await buildEnvelope(this.sess || this.signer, this.dom, this.cfg.encPubkey, this.reply.pk, kind, msg, this.sess ? this.auth : undefined);
    const res = await this._post("/api/submit", { envelope });
    return { ...res, orderHash };
  }
  async order({ side, price, size, tif = 0 }) {
    const trader = await this.address();
    return this.send("order", { trader, side, price: String(price), size: String(size), tif, nonce: this.nextNonce() });
  }
  async cancel(orderHash) { return this.send("cancel", { trader: await this.address(), orderHash, nonce: this.nextNonce() }); }
  async withdraw(amount) { return this.send("withdraw", { trader: await this.address(), amount: String(amount), nonce: this.nextNonce() }); }
  async revoke(session) { return this.send("revoke", { trader: await this.address(), session, nonce: this.nextNonce() }); }
  async queryAccount() { return this.send("query", { trader: await this.address(), nonce: this.nextNonce() }); }
  /** Fetch + decrypt new mailbox items; returns the new events. Verifies enclave signatures. */
  async poll() {
    const t = await this.address();
    const { items } = await this._get(`/api/mailbox/${t}?after=${this.after}`);
    const out = [];
    for (const it of items) {
      try { const ev = openReceipt(this.reply.sk, it.ct, this.cfg.signer); ev._i = it.i; out.push(ev); } catch { /* item for an older reply key */ }
      this.after = Math.max(this.after, it.i);
    }
    this.events.push(...out);
    return out;
  }
  /** Ask for the account snapshot and wait for it. */
  async account(timeoutMs = 8000) {
    await this.queryAccount();
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const evs = await this.poll();
      const a = evs.reverse().find((e) => e.type === "account");
      if (a) return a;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("account query timed out");
  }
}
