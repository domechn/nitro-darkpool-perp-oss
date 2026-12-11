import * as cdk from 'aws-cdk-lib';
import { NitroDarkpoolStack } from '../lib/stack';

const app = new cdk.App();
const ctx = (k: string, d = '') => String(app.node.tryGetContext(k) ?? d);

new NitroDarkpoolStack(app, 'NitroDarkpool', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION || 'ap-northeast-1' },
  appDir: ctx('appDir', '../app'),
  allowedCidr: ctx('allowedCidr'),
  relayerSecretArn: ctx('relayerSecretArn'),
  bpaExclusion: ctx('bpaExclusion') === 'true',
  certificateArn: ctx('certificateArn'),
  domainName: ctx('domainName'),
  pcr0Allow: ctx('pcr0Allow').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
  replaceNonce: ctx('replaceNonce'),
  chain: {
    RPC_URL: ctx('RPC_URL', 'https://opbnb-testnet-rpc.bnbchain.org'),
    CHAIN_ID: ctx('CHAIN_ID', '5611'),
    VAULT_ADDRESS: ctx('VAULT_ADDRESS'),
    REGISTRY_ADDRESS: ctx('REGISTRY_ADDRESS'),
    USDT_ADDRESS: ctx('USDT_ADDRESS'),
    START_BLOCK: ctx('START_BLOCK'),
    INSURANCE_ADDRESS: ctx('INSURANCE_ADDRESS', ''),
    INDEX_MODE: ctx('INDEX_MODE', 'binance'),
  },
});
