import assert from "node:assert/strict";
import { authorizeSession, deriveViewKey, eciesEncrypt, eciesDecrypt, orderDigest, domain, pkOf, buildEnvelope, newKeypair, openReceipt, batchDigest, hex, unhex, Wallet, verifyProof, leafHash, TYPES } from "../darkpool.js";
import { recoverAddress, TypedDataEncoder } from "ethers";

// ECIES vector (docs/vectors, CONTRACT.md)
const rsk = new Uint8Array(32).fill(7);
assert.equal(hex(pkOf(rsk)), "13be4feaeaf204c7fd3358fc9c00721881d174278128227ec674f37f7fe97b6d");
const blob = eciesEncrypt(pkOf(rsk), new TextEncoder().encode("hello dark pool"), new Uint8Array(32).fill(9), new Uint8Array(12).fill(3));
assert.equal(hex(blob), "57db4b359f23ae5e146e4e2512056704722506348c150c14753d0c933d04d4210303030303030303030303032eca784c467973f9ce57c1c6776c7d691c70174717d3648b0553fedd95cc8a");
assert.equal(new TextDecoder().decode(eciesDecrypt(rsk, blob)), "hello dark pool");

// EIP-712 vector
const w = new Wallet("0x" + "01".repeat(32));
assert.equal(w.address.toLowerCase(), "0x1a642f0e3c3af545e7acbd38b07251b3990914f1");
const dom = domain(31337, "0x" + "22".repeat(20));
const order = { trader: w.address, side: 0, price: "60000000000", size: "100000000", tif: 0, nonce: 1 };
assert.equal(orderDigest(dom, order), "0xfd9d43ce6ec5be2f65cb5f09e2c421affe8594142092c8fb396a5db7282586ff");
const sig = await w.signTypedData(dom, { Order: TYPES.Order }, order);
assert.equal(sig.slice(2), "87cf80f9c635a865c020326dcf74e9e9b3e5bc1960f4a7fd348efa783fefdd3b680af9a2de7e0dc90c00199896c36627f3d0a758570ce507dc2074dcfc3497bb1b");

// batch digest vector (same as forge + cast + Rust)
const d = batchDigest(31337, "0x" + "22".repeat(20), {
  batchId: 3, prevRoot: "0x" + "00".repeat(31) + "aa", newRoot: "0x" + "00".repeat(31) + "bb", blobHash: "0x" + "00".repeat(31) + "cc",
  depositsProcessed: 4, withdrawals: [{ user: "0x" + "11".repeat(20), amount: 5000000 }],
});
assert.equal(d, "0xa62283d695ef7b309f3c5695d68bebefe9f260ee057e952ada98c85450475156");

// merkle proof of a 1-leaf and 2-leaf tree
const l0 = leafHash(w.address, 1n, 0n, 0n, "0x" + "00".repeat(32));
assert.ok(verifyProof(l0, [], l0));
// Authorize vector (same values as enclave/session_test.go and docs/vectors/authorize.txt)
import fs from "node:fs";
const [vSess, vDigest, vSig] = fs.readFileSync(new URL("../../docs/vectors/authorize.txt", import.meta.url), "utf8").trim().split("\n");
const sw = new Wallet("0x" + "02".repeat(32));
assert.equal(sw.address.toLowerCase(), "0x" + vSess);
const au = await authorizeSession(w, dom, sw.address, 4102444800);
assert.equal(au.sig.slice(2), vSig);
assert.equal(TypedDataEncoder.hash(dom, { Authorize: TYPES.Authorize }, { trader: w.address, session: sw.address, expiry: 4102444800 }), "0x" + vDigest);
assert.equal(recoverAddress("0x" + vDigest, au.sig).toLowerCase(), w.address.toLowerCase());

// Deterministic ViewKey derivation: same wallet + domain always recovers identical X25519 keypair
const vk1 = await deriveViewKey(w, dom);
const vk2 = await deriveViewKey(w, dom);
assert.equal(hex(vk1.sk), hex(vk2.sk));
assert.equal(hex(vk1.pk), hex(vk2.pk));
const vkOtherChain = await deriveViewKey(w, domain(5611, "0x" + "22".repeat(20)));
assert.notEqual(hex(vk1.sk), hex(vkOtherChain.sk));
const vkOtherVer = await deriveViewKey(w, dom, 2);
assert.notEqual(hex(vk1.sk), hex(vkOtherVer.sk));
const ctVk = eciesEncrypt(vk1.pk, new TextEncoder().encode("cross-browser secret"));
assert.equal(new TextDecoder().decode(eciesDecrypt(vk2.sk, ctVk)), "cross-browser secret");
console.log("JS vectors OK");
