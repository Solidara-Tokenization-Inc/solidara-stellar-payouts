// End-to-end passkey test on Stellar testnet, using Chromium's virtual WebAuthn
// authenticator (no real device needed): create a passkey wallet, get set up,
// receive a rent round, claim it with the passkey, see the hold state, and load
// the issuer console. Needs the demo server running (npm run demo) and Chromium:
//   CHROME_PATH=/path/to/chrome npm run e2e     (or: npx playwright install chromium)
// Screenshots go to e2e/out/.
const { chromium } = require('playwright-core');
const fs = require('fs');
const BASE = process.env.BASE_URL || 'http://localhost:8799';
const shot = async (page, n) => { await page.screenshot({ path: `${__dirname}/out/${n}.png`, fullPage: false }); console.log('shot', n); };
(async () => {
  const cache = `${process.env.HOME}/.cache/ms-playwright`;
  const found = fs.existsSync(cache) && fs.readdirSync(cache).find(d => /^chromium-\d/.test(d));
  const executablePath = process.env.CHROME_PATH || (found ? `${cache}/${found}/chrome-linux64/chrome` : undefined);
  const browser = await chromium.launch({ executablePath });
  fs.mkdirSync(__dirname + '/out', { recursive: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  const logs = [];
  page.on('request', r => { if (r.url().includes('/api/')) logs.push('req ' + r.method() + ' ' + r.url()); });
  page.on('response', async r => { if (r.url().includes('/api/send') || r.url().includes('/api/onboard')) logs.push('res ' + r.status() + ' ' + r.url() + ' ' + (await r.text().catch(()=>'')).slice(0,400)); });
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') logs.push(m.type() + ': ' + m.text().slice(0, 300)); });
  page.on('pageerror', e => logs.push('pageerror: ' + e.message));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.goto(BASE + '/');
  await page.getByText('Make your passkey').waitFor({ timeout: 30000 });
  await shot(page, '1-signed-out');
  const t0 = Date.now();
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await page.getByText(/You are on the ledger|Your share is waiting/).waitFor({ timeout: 90000 }).catch(async e => { await shot(page, 'x-create-fail'); console.log('BODY', (await page.locator('.col').innerText()).slice(0, 1500)); console.log('LOGS\n' + logs.join('\n')); throw e; });
  console.log('onboarded in', (Date.now() - t0) / 1000, 's');
  await shot(page, '2-ready');
  const wallet = await page.locator('.foot a.mono').first().textContent();
  console.log('wallet', wallet);
  // issuer pays a round
  const dep = await (await fetch(BASE + '/api/issuer/deposit', { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ amount: 300, memo: 'March rent' }) })).json();
  console.log('deposit', JSON.stringify(dep));
  await page.reload();
  await page.getByText('Your share is waiting').waitFor({ timeout: 60000 });
  await shot(page, '3-due');
  const btn = page.getByRole('button', { name: /Claim .* with Face ID/ });
  console.log('button', await btn.textContent());
  await btn.click();
  await page.getByText('Paid. It is in your wallet.').waitFor({ timeout: 120000 }).catch(async e => { await shot(page, 'x-claim-fail'); console.log('LOGS\n' + logs.join('\n')); throw e; });
  await shot(page, '4-paid');
  console.log('receipt', await page.locator('.receipt').first().textContent());
  const post = (path, body) => fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) }).then(r => r.json());
  await post('/api/issuer/deposit', { amount: 60, memo: 'April rent' });
  console.log('freeze', JSON.stringify(await post('/api/issuer/freeze', { account: wallet, frozen: true })));
  await page.reload();
  await page.getByText('Your wallet is on hold', { exact: false }).first().waitFor({ timeout: 60000 });
  await shot(page, '4b-frozen');
  await post('/api/issuer/freeze', { account: wallet, frozen: false });
  await page.goto(BASE + '/issuer');
  await page.getByText('II · Holders').waitFor();
  await page.waitForTimeout(4000);
  await shot(page, '5-issuer');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(BASE + '/');
  await page.waitForTimeout(6000);
  await shot(page, '6-phone');
  console.log('LOGS\n' + logs.join('\n'));
  await browser.close();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
