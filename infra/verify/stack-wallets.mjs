#!/usr/bin/env node
// Prints ONLY the addresses (and tBNB balances) of the stack's relayer and market-maker keys.
// Keys are read from Secrets Manager into memory via the aws CLI and never printed or written.
// Usage (from this dir, after npm ci in ../../app/scripts):
//   AWS_PROFILE=<profile> node stack-wallets.mjs [--fund relayer=0.05,mm=0.03]
// --fund sends tBNB from the app deployer (~/.nitro-darkpool/deployer.mnemonic) and keeps >= 0.03 tBNB there.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(path.resolve(process.env.APP_SCRIPTS || '../../app/scripts') + '/');
const { ethers } = require('ethers');
const region = process.env.AWS_REGION || 'ap-northeast-1';
const RPC = process.env.RPC_URL || 'https://opbnb-testnet-rpc.bnbchain.org';
const out = JSON.parse(fs.readFileSync(new URL('../cdk-outputs.json', import.meta.url))).NitroDarkpool;
const stackRes = JSON.parse(execFileSync('aws', ['cloudformation', 'describe-stack-resources', '--stack-name', 'NitroDarkpool', '--region', region, '--output', 'json']));
const secretArn = (prefix) => stackRes.StackResources.find((r) => r.ResourceType === 'AWS::SecretsManager::Secret' && r.LogicalResourceId.startsWith(prefix)).PhysicalResourceId;
const key = (arn) => '0x' + execFileSync('aws', ['secretsmanager', 'get-secret-value', '--secret-id', arn, '--region', region, '--query', 'SecretString', '--output', 'text']).toString().trim().replace(/^0x/, '');
const provider = new ethers.JsonRpcProvider(RPC, Number(process.env.CHAIN_ID || 5611), { staticNetwork: true });
const wallets = { relayer: new ethers.Wallet(key(out.RelayerSecretArn || secretArn('Relayer'))).address, mm: new ethers.Wallet(key(secretArn('MmKey'))).address };

const fi = process.argv.indexOf('--fund');
if (fi > 0) {
  const want = Object.fromEntries(process.argv[fi + 1].split(',').map((kv) => kv.split('=')));
  const mf = process.env.MNEMONIC_FILE || path.join(os.homedir(), '.nitro-darkpool', 'deployer.mnemonic');
  const dep = ethers.HDNodeWallet.fromPhrase(fs.readFileSync(mf, 'utf8').trim().split(/\s+/).join(' ').toLowerCase(), undefined, "m/44'/60'/0'/0/0").connect(provider);
  const signer = new ethers.NonceManager(dep);
  const total = Object.values(want).reduce((a, v) => a + ethers.parseEther(v), 0n);
  const bal = await provider.getBalance(dep.address);
  if (bal - total < ethers.parseEther('0.03')) throw new Error(`deployer ${ethers.formatEther(bal)} tBNB: funding ${ethers.formatEther(total)} would leave < 0.03`);
  for (const [n, v] of Object.entries(want)) {
    const tx = await signer.sendTransaction({ to: wallets[n], value: ethers.parseEther(v) });
    await tx.wait();
    console.log(`funded ${n} ${wallets[n]} +${v} tBNB tx ${tx.hash}`);
  }
}
for (const [n, a] of Object.entries(wallets)) console.log(`${n} ${a} ${ethers.formatEther(await provider.getBalance(a))} tBNB`);
