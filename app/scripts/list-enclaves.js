#!/usr/bin/env node
// Lists every signer ever registered in EnclaveRegistry (EnclaveRegistered/EnclaveRevoked logs) and its current isEnclave.
// env: RPC_URL, CHAIN_ID, REGISTRY_ADDRESS, START_BLOCK. Read-only.
import { ethers } from "ethers";

const e = process.env;
const provider = new ethers.JsonRpcProvider(e.RPC_URL, Number(e.CHAIN_ID), { staticNetwork: true });
const reg = new ethers.Contract(e.REGISTRY_ADDRESS, ["event EnclaveRegistered(address indexed signer, bytes pcr0)", "event EnclaveRevoked(address indexed signer)", "function isEnclave(address) view returns (bool)"], provider);
const head = await provider.getBlockNumber();
const seen = new Map();
for (let from = Number(e.START_BLOCK); from <= head; from += 2000) {
  const to = Math.min(head, from + 1999);
  for (const l of await reg.queryFilter("*", from, to)) {
    const s = l.args.signer.toLowerCase();
    const r = seen.get(s) || { events: [] };
    r.events.push(`${l.fragment.name}@${l.blockNumber} ${l.transactionHash}`);
    if (l.fragment.name === "EnclaveRegistered") r.pcr0 = l.args.pcr0;
    seen.set(s, r);
  }
}
for (const [s, r] of seen) console.log(`${s} active=${await reg.isEnclave(s)} pcr0=${r.pcr0?.slice(0, 18)}... ${r.events.join(" | ")}`);
