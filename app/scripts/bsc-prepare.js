#!/usr/bin/env node
// Prepares the BSC testnet e2e: creates (once) throwaway mm/user keys in .run/bsc-keys.json (chmod 600), tops them up with a little tBNB
// from the deployer, prints only addresses and balances. `--get <name>` prints one private key for command substitution (never logged).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";

const NET = process.env.NETWORK === "opbnb" ? { name: "opbnb", id: 5611, rpc: process.env.OPBNB_RPC || "https://opbnb-testnet-rpc.bnbchain.org" } : { name: "bsc", id: 97, rpc: process.env.BSC_RPC || "https://bsc-testnet.publicnode.com" }; // NETWORK=opbnb|bsc (default bsc)
const RPC = NET.rpc;
const dir = path.join(os.homedir(), ".nitro-darkpool");
const clean = (s) => s.trim().split(/\s+/).join(" ").toLowerCase();
let dep;
if (fs.existsSync(path.join(dir, "deployer.mnemonic"))) dep = ethers.HDNodeWallet.fromPhrase(clean(fs.readFileSync(path.join(dir, "deployer.mnemonic"), "utf8")), undefined, "m/44'/60'/0'/0/0");
else dep = new ethers.Wallet(fs.readFileSync(path.join(dir, "deployer.key"), "utf8").trim());
const kf = ".run/bsc-keys.json";
fs.mkdirSync(".run", { recursive: true });
if (!fs.existsSync(kf)) {
  fs.writeFileSync(kf, JSON.stringify({ mm: ethers.Wallet.createRandom().privateKey, user: ethers.Wallet.createRandom().privateKey }), { mode: 0o600 });
  fs.chmodSync(kf, 0o600);
}
const keys = JSON.parse(fs.readFileSync(kf, "utf8"));
const get = process.argv.indexOf("--get");
if (get > 0) { console.log(process.argv[get + 1] === "deployer" ? dep.privateKey : keys[process.argv[get + 1]]); process.exit(0); }
const provider = new ethers.JsonRpcProvider(RPC, NET.id, { staticNetwork: true });
const signer = new ethers.NonceManager(dep.connect(provider));
for (const n of ["mm", "user"]) {
  const a = new ethers.Wallet(keys[n]).address;
  const b = await provider.getBalance(a);
  const [lo, top] = NET.name === "opbnb" ? ["0.0005", "0.001"] : ["0.006", "0.01"];
  if (b < ethers.parseEther(lo)) await (await signer.sendTransaction({ to: a, value: ethers.parseEther(top) })).wait();
  console.log(`${n} ${a} balance ${ethers.formatEther(await provider.getBalance(a))} tBNB`);
}
console.log(`deployer balance ${ethers.formatEther(await provider.getBalance(dep.address))} tBNB`);
