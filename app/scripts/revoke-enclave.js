#!/usr/bin/env node
// Owner step: EnclaveRegistry.revokeEnclave(signer) for an enclave that no longer exists (replaced instance).
// env: RPC_URL, CHAIN_ID, REGISTRY_ADDRESS, OWNER_KEY. usage: node scripts/revoke-enclave.js 0xSigner
import { ethers } from "ethers";

const e = process.env;
const signer = process.argv[2];
if (!ethers.isAddress(signer)) { console.error("usage: revoke-enclave.js 0xSigner"); process.exit(2); }
const provider = new ethers.JsonRpcProvider(e.RPC_URL, Number(e.CHAIN_ID), { staticNetwork: true });
const reg = new ethers.Contract(e.REGISTRY_ADDRESS, ["function revokeEnclave(address)", "function isEnclave(address) view returns (bool)"], new ethers.Wallet(e.OWNER_KEY, provider));
if (!(await reg.isEnclave(signer))) { console.log(`${signer} is not registered`); process.exit(0); }
const tx = await reg.revokeEnclave(signer);
await tx.wait();
console.log(`revoked ${signer} tx ${tx.hash}`);
