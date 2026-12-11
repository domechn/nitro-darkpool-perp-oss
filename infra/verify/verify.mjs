// Off-instance attestation check. Usage: node verify.mjs <url> [expectedPcr0Hex]
// Verifies: COSE_Sign1 ES384 signature, cert chain to the AWS Nitro root CA, nonce echo, PCR0 non-zero (and == expected).
import { Decoder } from 'cbor-x';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const [url, expected] = process.argv.slice(2);
const dec = new Decoder({ mapsAsObjects: false, useRecords: false });
const ROOT_SHA256 = '641A0321A3E244EFE456463195D606317ED7CDCC3C1756E09893F3C68F79BB5B';

const rootPem = join(here, 'root.pem');
if (!existsSync(rootPem)) {
  const zip = join(here, 'root.zip');
  execFileSync('curl', ['-fsSL', '-o', zip, 'https://aws-nitro-enclaves.amazonaws.com/AWS_NitroEnclaves_Root-G1.zip']);
  execFileSync('unzip', ['-o', '-q', zip, '-d', here]);
}
const root = new crypto.X509Certificate(readFileSync(rootPem));
const rootFp = root.fingerprint256.replaceAll(':', '');
if (rootFp !== ROOT_SHA256) throw new Error(`root CA fingerprint mismatch: ${rootFp}`);

const nonce = crypto.randomBytes(16).toString('hex');
const r = await (await fetch(`${url}/api/attestation?nonce=${nonce}`)).json();
const cose = dec.decode(Buffer.from(r.doc_b64, 'base64'));
const [protectedB, , payloadB, sig] = cose;
const doc = dec.decode(payloadB);
const get = (k) => doc.get(k);

const leaf = new crypto.X509Certificate(Buffer.from(get('certificate')));
const bundle = get('cabundle').map((c) => new crypto.X509Certificate(Buffer.from(c)));
// chain: leaf <- bundle[last] ... <- bundle[0] (root)
const chain = [leaf, ...[...bundle].reverse()];
if (!bundle[0].raw.equals(root.raw)) throw new Error('cabundle[0] is not the pinned AWS Nitro root');
for (let i = 0; i < chain.length - 1; i++) {
  if (!chain[i].verify(chain[i + 1].publicKey)) throw new Error(`cert ${i} not signed by cert ${i + 1}`);
}
const now = Date.now();
for (const c of chain) if (now < Date.parse(c.validFrom) || now > Date.parse(c.validTo)) throw new Error('cert outside validity');

// COSE Sig_structure
const enc = new (await import('cbor-x')).Encoder({ useRecords: false, tagUint8Array: false });
const sigStruct = enc.encode(['Signature1', Buffer.from(protectedB), Buffer.alloc(0), Buffer.from(payloadB)]);
const ok = crypto.verify('sha384', sigStruct, { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig));
if (!ok) throw new Error('COSE signature invalid');

const gotNonce = Buffer.from(get('nonce') || []).toString('hex');
if (gotNonce !== nonce) throw new Error(`nonce mismatch ${gotNonce} != ${nonce}`);
const pcr0 = Buffer.from(get('pcrs').get(0)).toString('hex');
if (/^0+$/.test(pcr0)) throw new Error('PCR0 is all zeros (debug mode?)');
if (expected && expected.toLowerCase() !== pcr0) throw new Error(`PCR0 ${pcr0} != expected ${expected}`);
const pub = Buffer.from(get('public_key') || []).toString('hex');
const userData = Buffer.from(get('user_data') || []).toString('hex');
if (r.enc_pubkey_hex && userData && userData !== r.enc_pubkey_hex) throw new Error('user_data != enc_pubkey_hex');

console.log(JSON.stringify({
  ok: true, module_id: get('module_id'), digest: get('digest'), timestamp: new Date(Number(get('timestamp'))).toISOString(),
  cose_signature: 'valid (ES384)', chain: 'leaf -> ... -> AWS Nitro root G1 (sha256 ' + rootFp + ')',
  nonce, pcr0, pcr0_matches_expected: expected ? true : 'not checked', public_key_hex: pub, user_data_hex: userData,
  signer_address: r.signer_address, host_reported_pcr0: r.pcr0_hex, mock: r.mock,
}, null, 2));
