#!/usr/bin/env node
// Owner step (TESTNET ONLY): Vault.resetEpoch() after a fresh enclave started while the chain root is non-zero.
// env: RPC_URL, CHAIN_ID, VAULT_ADDRESS, OWNER_KEY. Prints only the tx hash.
import { ethers } from "ethers";

const e = process.env;
const provider = new ethers.JsonRpcProvider(e.RPC_URL, Number(e.CHAIN_ID), { staticNetwork: true });
const vault = new ethers.Contract(e.VAULT_ADDRESS, ["function resetEpoch()", "function stateRoot() view returns (bytes32)", "function nextBatchId() view returns (uint256)", "function depositsProcessed() view returns (uint256)"], new ethers.Wallet(e.OWNER_KEY, provider));
const root = await vault.stateRoot();
if (root === ethers.ZeroHash && (await vault.depositsProcessed()) === 0n) { console.log("root already zero; nothing to reset"); process.exit(0); }
const tx = await vault.resetEpoch();
await tx.wait();
console.log(`resetEpoch tx ${tx.hash} (old root ${root}, nextBatchId ${await vault.nextBatchId()})`);
