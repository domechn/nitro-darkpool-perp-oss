// Reads the receipt of each tx hash given on the command line from chain 97 and prints status + block.
import { createRequire } from "node:module";
const require = createRequire(new URL("../../app/scripts/", import.meta.url));
const { ethers } = require("ethers");
const p = new ethers.JsonRpcProvider("https://bsc-testnet.publicnode.com", 97, { staticNetwork: true });
for (const h of process.argv.slice(2)) {
  const r = await p.getTransactionReceipt(h);
  console.log(h, r ? `status=${r.status} block=${r.blockNumber} logs=${r.logs.length}` : "NOT FOUND");
}
