// Headless B1 check: connect with a signing shim (key kept in this Node process), IOC buy 0.01 BTC, click
// "Check Merkle proof" right after the fill (batch not mined yet), then again after it settles.
// usage: NODE_PATH=<qa/pw/node_modules> PLAYWRIGHT_BROWSERS_PATH=<qa/pw/browsers> USER_KEYS_FILE=<.run/bsc-keys.json> \
//        ETHERS_DIR=<app>/scripts node ui-b1.cjs <url> <shotDir>
const { chromium } = require('playwright');
const fs = require('fs');
const { ethers } = require(require.resolve('ethers', { paths: [process.env.ETHERS_DIR] }));
const [url, shots] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const provider = new ethers.JsonRpcProvider('https://bsc-testnet.publicnode.com', 97, { staticNetwork: true });
const wallet = new ethers.Wallet(JSON.parse(fs.readFileSync(process.env.USER_KEYS_FILE, 'utf8')).user, provider);
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1500 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror ' + e.message));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`http ${r.status()} ${r.url()}`); });
  await page.exposeFunction('__sign', async (method, params) => {
    if (method === 'eth_signTypedData_v4') { const t = JSON.parse(params[1]); delete t.types.EIP712Domain; return wallet.signTypedData(t.domain, t.types, t.message); }
    if (method === 'eth_sendTransaction') { const p = params[0]; const tx = await wallet.sendTransaction({ to: p.to, data: p.data, value: p.value || 0 }); return tx.hash; }
    return provider.send(method, params);
  });
  await page.addInitScript((addr) => {
    window.ethereum = { isMetaMask: true, on() {}, removeListener() {}, request: async ({ method, params = [] }) => {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [addr];
      if (method === 'eth_chainId') return '0x61';
      if (method === 'wallet_switchEthereumChain') return null;
      return window.__sign(method, params);
    } };
  }, wallet.address);
  const out = {};
  await page.goto(url); await sleep(3000);
  await page.click('#connect'); await sleep(3000);
  await page.selectOption('#side', '0'); await page.selectOption('#tif', '1'); await page.fill('#size', '0.01'); await page.fill('#price', '');
  await page.click('#place');
  const t0 = Date.now();
  while (Date.now() - t0 < 60000 && !/FILL/.test(await page.locator('#log').innerText())) await sleep(300);
  out.fill = (await page.locator('#log').innerText()).split('\n').find((l) => /FILL/.test(l)) || 'NO FILL';
  // click verify repeatedly while the batch for this fill is pending
  out.verifyRightAfterFill = [];
  for (let i = 0; i < 6; i++) {
    await page.click('#verify'); await sleep(2500);
    out.verifyRightAfterFill.push((await page.locator('#verifyOut').innerText()).replace(/\n/g, ' | '));
    if (/pending|not available/.test(out.verifyRightAfterFill.at(-1))) break;
  }
  await page.screenshot({ path: shots + '/b1-verify-pending.png', fullPage: true });
  await sleep(20000);
  await page.click('#verify'); await sleep(3000);
  out.verifyAfterSettle = (await page.locator('#verifyOut').innerText()).replace(/\n/g, ' | ');
  await page.screenshot({ path: shots + '/b1-verify-settled.png', fullPage: true });
  // close the position so the account is flat again
  await page.click('#closePos'); await sleep(8000);
  out.close = (await page.locator('#log').innerText()).split('\n').filter((l) => /FILL|close/.test(l)).slice(0, 2);
  out.logErrors = (await page.locator('#log').innerText()).split('\n').filter((l) => /ERROR/.test(l));
  out.errors = errors;
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
