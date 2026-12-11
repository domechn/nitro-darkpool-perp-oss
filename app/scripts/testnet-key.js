#!/usr/bin/env node
// Resolve the BSC testnet deployer: ~/.nitro-darkpool/deployer.key (hex), then deployer.mnemonic (BIP-39, m/44'/60'/0'/0/0),
// else generate a fresh testnet-only key (chmod 600). Prints ONLY the address (and balance with --balance). Never prints the secret.
// `--export` prints "export DEPLOY_KEY=..." for piping into deploy; only used internally by deploy-bsc-testnet.sh.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";

const dir = path.join(os.homedir(), ".nitro-darkpool");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const kf = path.join(dir, "deployer.key"), mf = path.join(dir, "deployer.mnemonic");
let wallet, source;
if (fs.existsSync(mf)) {
  try { wallet = ethers.HDNodeWallet.fromPhrase(fs.readFileSync(mf, "utf8").trim().split(/\s+/).join(" ").toLowerCase(), undefined, "m/44'/60'/0'/0/0"); source = "deployer.mnemonic"; }
  catch { console.error("WARN deployer.mnemonic exists but is not a valid BIP-39 phrase (content not shown)"); }
}
if (!wallet && fs.existsSync(kf)) { wallet = new ethers.Wallet(fs.readFileSync(kf, "utf8").trim()); source = "deployer.key"; }
if (!wallet) { wallet = ethers.Wallet.createRandom(); fs.writeFileSync(kf, wallet.privateKey + "\n", { mode: 0o600 }); fs.chmodSync(kf, 0o600); source = "generated deployer.key"; }
if (process.argv.includes("--export")) { console.log(wallet.privateKey); process.exit(0); }
console.log(`address ${wallet.address} (source: ${source})`);
if (process.argv.includes("--balance")) {
  const p = new ethers.JsonRpcProvider(process.env.NETWORK === "opbnb" ? (process.env.OPBNB_RPC || "https://opbnb-testnet-rpc.bnbchain.org") : (process.env.BSC_RPC || "https://bsc-testnet.publicnode.com"), process.env.NETWORK === "opbnb" ? 5611 : 97, { staticNetwork: true });
  try { console.log(`tBNB balance ${ethers.formatEther(await p.getBalance(wallet.address))}`); } catch (e) { console.log("balance check failed: " + e.message); }
}
