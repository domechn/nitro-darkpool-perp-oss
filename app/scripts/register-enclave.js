#!/usr/bin/env node
// Owner step: verify the enclave attestation, then EnclaveRegistry.registerEnclave(signer, pcr0).
// env: HOST_URL, RPC_URL, CHAIN_ID, REGISTRY_ADDRESS, OWNER_KEY, EXPECT_PCR0=<PCR0 of your own build> (required for real enclaves), [ALLOW_MOCK=1 for --dev enclaves]
import crypto from "node:crypto";
import { ethers } from "ethers";
import { verifyAttestation } from "./verify-attestation.js";

const e = process.env;
const nonce = crypto.randomBytes(16).toString("hex");
const j = await (await fetch(`${e.HOST_URL || "http://127.0.0.1:8080"}/api/attestation?nonce=${nonce}`)).json();
const r = await verifyAttestation({ docB64: j.doc_b64, nonceHex: nonce, expectSigner: j.signer_address, expectEnc: j.enc_pubkey_hex, expectPcr0: e.EXPECT_PCR0, allowMock: e.ALLOW_MOCK === "1" });
for (const c of r.checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}`);
if (!r.ok) { console.error("attestation not acceptable; not registering"); process.exit(1); }
// A genuine AWS attestation proves which image runs, not that it is ours: without a PCR0 to compare, any image passes.
if (!r.mock && !e.EXPECT_PCR0) { console.error("EXPECT_PCR0 is required to register a real enclave; not registering"); process.exit(1); }
const provider = new ethers.JsonRpcProvider(e.RPC_URL, Number(e.CHAIN_ID), { staticNetwork: true });
const owner = new ethers.Wallet(e.OWNER_KEY, provider);
const reg = new ethers.Contract(e.REGISTRY_ADDRESS, ["function registerEnclave(address,bytes)", "function isEnclave(address) view returns (bool)"], owner);
if (await reg.isEnclave(j.signer_address)) { console.log("already registered"); process.exit(0); }
if (r.mock && Number(e.CHAIN_ID) !== 31337) { console.error("refusing to register a MOCK (--dev) enclave on a public chain"); process.exit(1); }
// real docs: register the PCR0 read from the verified document. Local anvil + mock only: a fixed dev marker
// (the Registry rejects the mock's 48 identical bytes).
const pcr0 = r.mock ? crypto.createHash("sha384").update("darkpool-dev-mock-enclave").digest("hex") : r.pcr0;
const tx = await reg.registerEnclave(j.signer_address, "0x" + pcr0);
await tx.wait();
console.log(`registered signer ${j.signer_address} pcr0 ${pcr0}${j.mock ? " (MOCK dev enclave)" : ""} tx ${tx.hash}`);
