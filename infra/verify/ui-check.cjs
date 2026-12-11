// Headless check of the deployed page through the ALB (reuses the QA Playwright install).
// usage: NODE_PATH=<qa/pw/node_modules> PLAYWRIGHT_BROWSERS_PATH=<qa/pw/browsers> node ui-check.cjs <url> <shotDir>
// Wallet shim: read-only, answers accounts with a throwaway address, rejects wallet_switchEthereumChain with 4902
// so the page must call wallet_addEthereumChain (params recorded). No keys, no transactions.
const { chromium } = require('playwright');
const [url, shots] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 1500 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror ' + e.message));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`http ${r.status()} ${r.url()}`); });
  await page.addInitScript(() => {
    window.__calls = [];
    const rpc = async (method, params) => { const r = await fetch('https://bsc-testnet.publicnode.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); const j = await r.json(); if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code }); return j.result; };
    let chain = '0x1';
    window.ethereum = { isMetaMask: true, on() {}, removeListener() {}, request: async ({ method, params = [] }) => {
      window.__calls.push({ method, params });
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return ['0x000000000000000000000000000000000000dEaD'];
      if (method === 'eth_chainId') return chain;
      if (method === 'wallet_switchEthereumChain') throw Object.assign(new Error('Unrecognized chain'), { code: 4902 });
      if (method === 'wallet_addEthereumChain') { chain = params[0].chainId; return null; }
      return rpc(method, params);
    } };
  });
  const out = {};
  const r = await page.goto(url);
  out.status = r.status(); out.contentType = r.headers()['content-type'];
  await sleep(5000);
  out.title = await page.title();
  out.index = await page.locator('#idx').innerText();
  out.bands = await page.locator('#bands').innerText();
  await page.screenshot({ path: shots + '/remote-01-load.png', fullPage: true });
  await page.click('#mint'); await sleep(800);
  out.beforeConnectError = (await page.locator('#log').innerText()).split('\n')[0];
  await page.click('#connect'); await sleep(4000);
  out.net = await page.locator('#net').innerText();
  out.addChain = (await page.evaluate(() => window.__calls)).find((c) => c.method === 'wallet_addEthereumChain')?.params[0] || null;
  await page.click('#att'); await sleep(3000);
  out.attestation = await page.locator('#attOut').innerText();
  await sleep(4000);
  out.batchLinks = await page.$$eval('#batches a', (as) => as.map((a) => a.href));
  await page.screenshot({ path: shots + '/remote-02-connected-attestation.png', fullPage: true });
  out.errors = errors;
  console.log(JSON.stringify(out, null, 2));
  await browser.close();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
