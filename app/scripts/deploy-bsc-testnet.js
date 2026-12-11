#!/usr/bin/env node
// Deploy MockUSDT, EnclaveRegistry and Vault to BSC testnet (97) or, with NETWORK=opbnb, opBNB testnet (5611) with ethers, from the compiled forge artifacts (contracts/out).
// Deployer = ~/.nitro-darkpool/deployer.mnemonic (m/44'/60'/0'/0/0), else deployer.key (see testnet-key.js). Prints only addresses.
// Usage: docker run ... forge build   (see scripts/test-all.sh)   then   node scripts/deploy-bsc-testnet.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";

const NET = process.env.NETWORK === "opbnb" ? { name: "opbnb", id: 5611, rpc: process.env.OPBNB_RPC || "https://opbnb-testnet-rpc.bnbchain.org" } : { name: "bsc", id: 97, rpc: process.env.BSC_RPC || "https://bsc-testnet.publicnode.com" }; // NETWORK=opbnb|bsc (default bsc)
const RPC = NET.rpc;
const dir = path.join(os.homedir(), ".nitro-darkpool");
const mf = path.join(dir, "deployer.mnemonic"), kf = path.join(dir, "deployer.key");
const clean = (s) => s.trim().split(/\s+/).join(" ").toLowerCase();
let w;
if (fs.existsSync(mf)) { try { w = ethers.HDNodeWallet.fromPhrase(clean(fs.readFileSync(mf, "utf8")), undefined, "m/44'/60'/0'/0/0"); } catch {} }
if (!w && fs.existsSync(kf)) w = new ethers.Wallet(fs.readFileSync(kf, "utf8").trim());
if (!w) { console.error("no deployer key or mnemonic in ~/.nitro-darkpool"); process.exit(1); }
const provider = new ethers.JsonRpcProvider(RPC, NET.id, { staticNetwork: true });
const signer = new ethers.NonceManager(w.connect(provider));
const bal = await provider.getBalance(w.address);
console.log(`deployer ${w.address} balance ${ethers.formatEther(bal)} tBNB`);
if (bal < ethers.parseEther("0.02")) { console.error("balance too low (need ~0.02 tBNB); fund the address above"); process.exit(2); }

const art = (n) => JSON.parse(fs.readFileSync(`contracts/out/${n}.sol/${n}.json`, "utf8"));
const deploy = async (n, ...args) => {
  const a = art(n);
  const f = new ethers.ContractFactory(a.abi, a.bytecode.object, signer);
  const c = await f.deploy(...args);
  const rc = await c.deploymentTransaction().wait();
  console.log(`${n} ${await c.getAddress()} (tx ${rc.hash}, block ${rc.blockNumber})`);
  return { c, block: rc.blockNumber };
};
const owner = w.address;
const usdt = await deploy("MockUSDT");
const reg = await deploy("EnclaveRegistry", owner);
const vault = await deploy("Vault", await usdt.c.getAddress(), await reg.c.getAddress(), owner);
fs.mkdirSync(".run", { recursive: true });
fs.writeFileSync(`.run/addresses-${NET.name}.env`, `CHAIN_ID=${NET.id}\nRPC_URL=${RPC}\nUSDT_ADDRESS=${await usdt.c.getAddress()}\nREGISTRY_ADDRESS=${await reg.c.getAddress()}\nVAULT_ADDRESS=${await vault.c.getAddress()}\nSTART_BLOCK=${usdt.block}\nOWNER=${owner}\n`);
console.log(`wrote .run/addresses-${NET.name}.env`);
