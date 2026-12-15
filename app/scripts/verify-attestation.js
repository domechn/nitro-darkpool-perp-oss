#!/usr/bin/env node
// Full verification of an AWS Nitro Enclaves attestation document (COSE_Sign1):
//   1. COSE_Sign1 ES384 signature over Sig_structure, checked with the leaf certificate in the document
//   2. certificate chain leaf -> cabundle intermediates -> AWS Nitro root CA (pinned, SHA-256 fingerprint checked), validity checked at the doc timestamp
//   3. PCR0 (optional --pcr0), nonce echo, signer pubkey (public_key) -> address, enc pubkey (user_data)
// Pure node:crypto, no deps. Usage:
//   verify-attestation.js --host http://127.0.0.1:8080 [--pcr0 <hex>] [--allow-mock]
//   verify-attestation.js --doc-b64 <b64> --nonce <hex> [--root file.pem] [--pcr0 hex] [--signer 0x..] [--enc <hex>]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AWS_ROOT_FINGERPRINT = "641A0321A3E244EFE456463195D606317ED7CDCC3C1756E09893F3C68F79BB5B";

export function cborDecode(buf) {
  let o = 0;
  const rd = () => {
    const ib = buf[o++]; const mt = ib >> 5; let ai = ib & 31; let v;
    if (ai < 24) v = ai; else if (ai === 24) v = buf[o++]; else if (ai === 25) { v = buf.readUInt16BE(o); o += 2; }
    else if (ai === 26) { v = buf.readUInt32BE(o); o += 4; } else if (ai === 27) { v = Number(buf.readBigUInt64BE(o)); o += 8; }
    else if (ai === 31) { // indefinite length (the NSM payload map uses it): items until the 0xff break
      const items = []; while (buf[o] !== 0xff) items.push(rd()); o++;
      if (mt === 2) return Buffer.concat(items);
      if (mt === 3) return items.join("");
      if (mt === 4) return items;
      if (mt === 5) { const m = new Map(); for (let i = 0; i < items.length; i += 2) m.set(items[i], items[i + 1]); return m; }
      throw new Error("bad cbor");
    }
    else throw new Error("bad cbor");
    switch (mt) {
      case 0: return v;
      case 1: return -1 - v;
      case 2: { const b = buf.subarray(o, o + v); o += v; return Buffer.from(b); }
      case 3: { const s = buf.subarray(o, o + v).toString("utf8"); o += v; return s; }
      case 4: { const a = []; for (let i = 0; i < v; i++) a.push(rd()); return a; }
      case 5: { const m = new Map(); for (let i = 0; i < v; i++) { const k = rd(); m.set(k, rd()); } return m; }
      case 6: return rd(); // tag: ignore
      case 7: return ai === 20 ? false : ai === 21 ? true : null;
    }
  };
  return rd();
}
const hdr = (mt, n) => n < 24 ? Buffer.from([(mt << 5) | n]) : n < 256 ? Buffer.from([(mt << 5) | 24, n]) : n < 65536 ? Buffer.from([(mt << 5) | 25, n >> 8, n & 255]) : n < 4294967296 ? Buffer.from([(mt << 5) | 26, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]) : (() => { const b = Buffer.alloc(9); b[0] = (mt << 5) | 27; b.writeBigUInt64BE(BigInt(n), 1); return b; })();
export const cborBytes = (b) => Buffer.concat([hdr(2, b.length), b]);
export const cborText = (s) => { const b = Buffer.from(s); return Buffer.concat([hdr(3, b.length), b]); };
export const cborArr = (items) => Buffer.concat([hdr(4, items.length), ...items]);
export const cborUint = (n) => hdr(0, n);
export const cborMap = (pairs) => Buffer.concat([hdr(5, pairs.length), ...pairs.flat()]);

const keccakAddr = async (pub65) => {
  const { keccak256 } = await import("ethers");
  return "0x" + keccak256(pub65.subarray(1)).slice(26);
};

/** returns {ok, checks:[{name,ok,detail}], pcr0, signer, encPubkey}. rootPem defaults to the pinned AWS root. */
export async function verifyAttestation({ docB64, nonceHex, rootPem, expectPcr0, expectSigner, expectEnc, allowMock = false }) {
  const checks = []; const add = (name, ok, detail = "") => { checks.push({ name, ok, detail }); return ok; };
  const raw = Buffer.from(docB64, "base64");
  if (raw[0] === 0x7b) {
    const m = JSON.parse(raw.toString());
    if (m.MOCK) {
      add("document is a REAL Nitro attestation", false, "this is the --dev MOCK document; no COSE signature or certificate chain exists");
      return { ok: allowMock, mock: true, checks, pcr0: m.pcrs?.["0"]?.slice(2), signer: null };
    }
  }
  let cose;
  try { cose = cborDecode(raw); } catch (e) { add("COSE_Sign1 parses", false, e.message); return { ok: false, checks }; }
  if (!Array.isArray(cose) || cose.length !== 4) { add("COSE_Sign1 structure", false, "expected 4-element array"); return { ok: false, checks }; }
  const [prot, , payloadB, sig] = cose;
  const doc = cborDecode(payloadB);
  const get = (k) => doc.get(k);
  add("COSE_Sign1 parses", true, `module_id=${get("module_id")} digest=${get("digest")}`);
  add("digest is SHA384", get("digest") === "SHA384");
  const alg = cborDecode(prot).get(1);
  add("COSE alg is ES384 (-35)", alg === -35, `alg=${alg}`);

  const leaf = new crypto.X509Certificate(get("certificate"));
  const sigStructure = cborArr([cborText("Signature1"), cborBytes(prot), cborBytes(Buffer.alloc(0)), cborBytes(payloadB)]);
  const sigOk = crypto.verify("sha384", sigStructure, { key: leaf.publicKey, dsaEncoding: "ieee-p1363" }, sig);
  add("COSE signature verifies with leaf certificate", sigOk);

  const root = new crypto.X509Certificate(rootPem ?? fs.readFileSync(path.join(__dirname, "aws-nitro-root-g1.pem")));
  const fp = root.fingerprint256.replace(/:/g, "");
  if (!rootPem) add("root is the pinned AWS Nitro root CA", fp === AWS_ROOT_FINGERPRINT, fp);
  const bundle = get("cabundle").map((c) => new crypto.X509Certificate(c)); // [root, intermediates...]
  add("cabundle[0] equals the trusted root", bundle[0] && bundle[0].raw.equals(root.raw));
  const ts = new Date(Number(get("timestamp")));
  const chain = [leaf, ...bundle.slice(1).reverse(), root]; // leaf, ..., root
  let chainOk = true, why = "";
  for (let i = 0; i < chain.length - 1; i++) {
    const c = chain[i], iss = chain[i + 1];
    if (!c.verify(iss.publicKey) || !c.checkIssued(iss)) { chainOk = false; why = `cert ${i} not issued by cert ${i + 1}`; break; }
  }
  for (const c of chain) if (ts < new Date(c.validFrom) || ts > new Date(c.validTo)) { chainOk = false; why = `cert ${c.subject.replace(/\n/g, ",")} not valid at ${ts.toISOString()}`; }
  if (!root.verify(root.publicKey)) { chainOk = false; why = "root not self-signed"; }
  add("certificate chain leaf -> root verifies (valid at attestation time)", chainOk, why || `${chain.length} certs, timestamp ${ts.toISOString()}`);

  const pcr0 = get("pcrs").get(0)?.toString("hex");
  add("PCR0 is non-zero", !!pcr0 && /[1-9a-f]/.test(pcr0), pcr0);
  if (expectPcr0) add("PCR0 matches expected", pcr0 === expectPcr0.toLowerCase().replace(/^0x/, ""));
  if (nonceHex !== undefined) add("nonce echoed", (get("nonce") ?? Buffer.alloc(0)).toString("hex") === nonceHex.replace(/^0x/, ""));
  const pub = get("public_key");
  const signer = pub && pub.length === 65 ? await keccakAddr(pub) : null;
  add("public_key is a 65-byte secp256k1 key (signer)", !!signer, signer ?? "");
  if (expectSigner) add("signer matches host-reported signer_address", signer?.toLowerCase() === expectSigner.toLowerCase());
  const enc = get("user_data")?.toString("hex");
  if (expectEnc) add("user_data equals enc pubkey", enc === expectEnc.replace(/^0x/, ""));
  return { ok: checks.every((c) => c.ok), mock: false, checks, pcr0, signer, encPubkey: enc };
}

const arg = (n) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : undefined; };
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let docB64 = arg("doc-b64"), nonce = arg("nonce"), signer = arg("signer"), enc = arg("enc");
  if (arg("host")) {
    nonce = crypto.randomBytes(16).toString("hex");
    const j = await (await fetch(`${arg("host")}/api/attestation?nonce=${nonce}`)).json();
    docB64 = j.doc_b64; signer ??= j.signer_address; enc ??= j.enc_pubkey_hex;
  }
  if (!docB64) { console.error("usage: verify-attestation.js --host URL | --doc-b64 B64 --nonce HEX [--root pem] [--pcr0 hex] [--signer 0x] [--enc hex] [--allow-mock]"); process.exit(2); }
  const r = await verifyAttestation({ docB64, nonceHex: nonce, rootPem: arg("root") ? fs.readFileSync(arg("root")) : undefined, expectPcr0: arg("pcr0"), expectSigner: signer, expectEnc: enc, allowMock: process.argv.includes("--allow-mock") });
  for (const c of r.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail ? "  [" + c.detail + "]" : ""}`);
  console.log(r.mock ? (r.ok ? "RESULT: MOCK document accepted only because --allow-mock was given (dev enclave)" : "RESULT: REFUSED, mock document") : r.ok ? `RESULT: VERIFIED  pcr0=${r.pcr0} signer=${r.signer}` : "RESULT: FAILED");
  process.exit(r.ok ? 0 : 1);
}
