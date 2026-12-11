// Builds a synthetic Nitro-shaped attestation (own P-384 CA chain, COSE_Sign1 ES384) and checks the verifier accepts it and rejects tampering.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { verifyAttestation, cborBytes, cborText, cborArr, cborUint, cborMap } from "../verify-attestation.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "att-"));
const sh = (...a) => execFileSync("openssl", a, { cwd: dir, stdio: "pipe" });
const mk = (name, subj, signer, ca) => {
  sh("ecparam", "-name", "secp384r1", "-genkey", "-noout", "-out", `${name}.key`);
  sh("req", "-new", "-key", `${name}.key`, "-subj", subj, "-out", `${name}.csr`);
  fs.writeFileSync(path.join(dir, `${name}.ext`), `basicConstraints=critical,CA:${ca ? "TRUE" : "FALSE"}\nkeyUsage=critical,${ca ? "keyCertSign,cRLSign" : "digitalSignature"}\n`);
  if (!signer) sh("x509", "-req", "-in", `${name}.csr`, "-signkey", `${name}.key`, "-days", "3", "-sha384", "-extfile", `${name}.ext`, "-out", `${name}.pem`);
  else sh("x509", "-req", "-in", `${name}.csr`, "-CA", `${signer}.pem`, "-CAkey", `${signer}.key`, "-CAcreateserial", "-days", "3", "-sha384", "-extfile", `${name}.ext`, "-out", `${name}.pem`);
};
mk("root", "/CN=test-root", null, true);
mk("inter", "/CN=test-inter", "root", true);
mk("leaf", "/CN=test-leaf", "inter", false);
const der = (n) => new crypto.X509Certificate(fs.readFileSync(path.join(dir, n + ".pem"))).raw;
const leafKey = crypto.createPrivateKey(fs.readFileSync(path.join(dir, "leaf.key")));

const signerPub = Buffer.concat([Buffer.from([4]), crypto.randomBytes(64)]);
const enc = crypto.randomBytes(32), nonce = crypto.randomBytes(8), pcr0 = Buffer.alloc(48, 7);
const build = (mutate = (x) => x) => {
  const payload = cborMap([
    [cborText("module_id"), cborText("i-test")], [cborText("digest"), cborText("SHA384")], [cborText("timestamp"), cborUint(Date.now())],
    [cborText("pcrs"), cborMap([[cborUint(0), cborBytes(pcr0)]])], [cborText("certificate"), cborBytes(der("leaf"))],
    [cborText("cabundle"), cborArr([cborBytes(der("root")), cborBytes(der("inter"))])], [cborText("public_key"), cborBytes(signerPub)],
    [cborText("user_data"), cborBytes(enc)], [cborText("nonce"), cborBytes(nonce)],
  ]);
  const prot = cborMap([[cborUint(1), Buffer.from([0x38, 34])]]); // alg: -35 (ES384)
  const sigStructure = cborArr([cborText("Signature1"), cborBytes(prot), cborBytes(Buffer.alloc(0)), cborBytes(payload)]);
  const sig = crypto.sign("sha384", sigStructure, { key: leafKey, dsaEncoding: "ieee-p1363" });
  const body = mutate({ prot, payload, sig });
  return Buffer.concat([Buffer.from([0xd2]), cborArr([cborBytes(body.prot), cborMap([]), cborBytes(body.payload), cborBytes(body.sig)])]).toString("base64");
};
const rootPem = fs.readFileSync(path.join(dir, "root.pem"));
const common = { nonceHex: nonce.toString("hex"), rootPem, expectPcr0: pcr0.toString("hex"), expectEnc: enc.toString("hex") };

let r = await verifyAttestation({ docB64: build(), ...common });
assert.ok(r.ok, JSON.stringify(r.checks.filter((c) => !c.ok)));
r = await verifyAttestation({ docB64: build((b) => ({ ...b, sig: Buffer.alloc(96, 1) })), ...common });
assert.ok(!r.ok && r.checks.some((c) => c.name.startsWith("COSE signature") && !c.ok), "bad signature must fail");
r = await verifyAttestation({ docB64: build(), ...common, expectPcr0: "00".repeat(48) });
assert.ok(!r.ok, "wrong PCR0 must fail");
r = await verifyAttestation({ docB64: build(), ...common, nonceHex: "deadbeef" });
assert.ok(!r.ok, "wrong nonce must fail");
// a different root than the one that issued the chain
mk("evil", "/CN=evil-root", null, true);
r = await verifyAttestation({ docB64: build(), ...common, rootPem: fs.readFileSync(path.join(dir, "evil.pem")) });
assert.ok(!r.ok, "untrusted root must fail");
// the real pinned AWS root must NOT accept this synthetic chain
r = await verifyAttestation({ docB64: build(), nonceHex: common.nonceHex });
assert.ok(!r.ok, "synthetic chain must not verify against the pinned AWS root");
// mock document
const mock = Buffer.from(JSON.stringify({ MOCK: true })).toString("base64");
assert.ok(!(await verifyAttestation({ docB64: mock })).ok);
assert.ok((await verifyAttestation({ docB64: mock, allowMock: true })).ok);
console.log("verify-attestation tests OK");

// Real NSM payloads use an indefinite-length map (0xbf ... 0xff); the decoder must accept it.
{
  const { cborDecode } = await import("../verify-attestation.js");
  const indef = Buffer.concat([Buffer.from([0xbf]), cborText("a"), cborUint(1), cborText("b"), cborBytes(Buffer.from([7])), Buffer.from([0xff])]);
  const m = cborDecode(indef);
  assert.equal(m.get("a"), 1);
  assert.deepEqual(m.get("b"), Buffer.from([7]));
  console.log("PASS indefinite-length map decodes");
}
