import pw from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';

const { chromium } = pw;
chromium.use(StealthPlugin());

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 9222;
const EMAIL = process.env.FALIX_EMAIL;
const PASSWORD = process.env.FALIX_PASSWORD;
const SERVER_ID = process.env.FALIX_SERVER_ID;
if (!EMAIL || !PASSWORD || !SERVER_ID) { console.error('missing FALIX_* env'); process.exit(2); }

const INJECTED_SCRIPT = `(function() {
  if (window.self === window.top) return;
  try {
    function getRandomInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
    let screenX = getRandomInt(800, 1200);
    let screenY = getRandomInt(400, 600);
    Object.defineProperty(MouseEvent.prototype, 'screenX', { value: screenX });
    Object.defineProperty(MouseEvent.prototype, 'screenY', { value: screenY });
  } catch (e) {}
  try {
    const originalAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(init) {
      const shadowRoot = originalAttachShadow.call(this, init);
      if (shadowRoot) {
        const checkAndReport = () => {
          const checkbox = shadowRoot.querySelector('input[type="checkbox"]');
          if (checkbox) {
            const rect = checkbox.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && window.innerWidth > 0 && window.innerHeight > 0) {
              window.__turnstile_data = { xRatio: (rect.left + rect.width / 2) / window.innerWidth, yRatio: (rect.top + rect.height / 2) / window.innerHeight };
              return true;
            }
          }
          return false;
        };
        if (!checkAndReport()) {
          const observer = new MutationObserver(() => { if (checkAndReport()) observer.disconnect(); });
          observer.observe(shadowRoot, { childList: true, subtree: true });
        }
      }
      return shadowRoot;
    };
  } catch (e) { console.error('[inject] hook fail', e); }
})();`;

function checkPort(port) {
  return new Promise(resolve => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
    s.setTimeout(1000, () => { s.destroy(); resolve(false); });
  });
}

async function launchChrome() {
  if (await checkPort(PORT)) { console.log('Chrome already running on port ' + PORT); return; }
  const candidates = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/google-chrome'];
  const chromePath = candidates.find(p => fs.existsSync(p));
  console.log('chrome path:', chromePath);
  if (!chromePath) throw new Error('Chrome not found');
  const args = [
    `--remote-debugging-port=${PORT}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-software-rasterizer', '--window-size=1280,720',
    '--no-sandbox', '--disable-setuid-sandbox', '--user-data-dir=/tmp/chrome_user_data',
    '--disable-dev-shm-usage',
  ];
  const child = spawn(chromePath, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env: process.env });
  child.stderr.on('data', () => {});
  child.unref();
  for (let i = 0; i < 30; i++) { if (await checkPort(PORT)) break; await sleep(1000); }
  if (!(await checkPort(PORT))) throw new Error('Chrome did not open debugging port');
  console.log('Chrome started');
}

async function hasToken(page) {
  return page.evaluate(() => {
    const el = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
    return !!(el && el.value && el.value.length > 20);
  }).catch(() => false);
}

async function tryClickTurnstile(page) {
  for (const frame of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(frame.url())) continue;
    const data = await frame.evaluate(() => window.__turnstile_data).catch(() => null);
    if (!data) continue;
    const el = await frame.frameElement().catch(() => null);
    if (!el) continue;
    const box = await el.boundingBox().catch(() => null);
    if (!box) continue;
    const x = box.x + box.width * data.xRatio;
    const y = box.y + box.height * data.yRatio;
    console.log('[turnstile] click', Math.round(x), Math.round(y), 'ratio', data.xRatio.toFixed(3), data.yRatio.toFixed(3), 'box', JSON.stringify(box));
    const client = await page.context().newCDPSession(page);
    await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await sleep(100 + Math.random() * 100);
    await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await client.detach().catch(() => {});
    return true;
  }
  return false;
}

async function solve(page, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let lastClick = 0;
  console.log('[turnstile] waiting...');
  while (Date.now() < end) {
    if (await hasToken(page)) { console.log('[turnstile] solved'); return true; }
    if (Date.now() - lastClick >= 5000) {
      const clicked = await tryClickTurnstile(page);
      if (clicked) lastClick = Date.now();
    }
    await sleep(1000);
  }
  console.log('[turnstile] timeout');
  return false;
}

const timerText = async page => page.locator('body').innerText().catch(() => '');
function parseTimer(text) {
  const m = text.match(/(\d+)\s*(?:hours?|小时)\s*(\d+)\s*(?:minutes?|分钟)\s*(\d+)\s*(?:seconds?|秒)/i);
  return m ? (+m[1] * 3600 + +m[2] * 60 + +m[3]) : -1;
}

await launchChrome();
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
const context = browser.contexts()[0];
const page = await context.newPage();
page.setDefaultTimeout(60000);
await page.setViewportSize({ width: 1280, height: 720 });
await page.addInitScript(INJECTED_SCRIPT);
page.on('console', msg => { const t = msg.text(); if (/turnstile|captcha|challenge/i.test(t)) console.log('CONSOLE', msg.type(), t.slice(0, 200)); });
page.on('response', res => { const u = res.url(); if (/\/api\/v1\/(auth|public\/servers|servers\/[^/]+\/console)/.test(u)) console.log('API', res.status(), res.request().method(), u.replace(SERVER_ID, '***')); });

await page.goto('https://client.falixnodes.net/auth/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForSelector('input[type="email"], input[name="email"], input#email', { timeout: 30000 });
const hydrated = await page.waitForFunction(() => {
  const el = document.querySelector('input[type="email"], input[name="email"], input#email');
  return !!(el && Object.keys(el).some(k => k.startsWith('__reactProps')));
}, { timeout: 30000 }).then(() => true).catch(() => false);
console.log('hydrated', hydrated);
const emailSel = 'input[name="email"], input#email, input[name="email-address"], input[type="email"], input[id="email-address"]';
const passSel = 'input[name="password"], input#password, input[type="password"], input[id="password"]';
await page.locator(emailSel).first().fill(EMAIL);
await page.locator(passSel).first().fill(PASSWORD);
console.log('filled credentials');
const t1 = await solve(page, 90000);
console.log('login turnstile', t1);
await page.locator('button[type="submit"]').first().click().catch(async () => { await page.getByRole('button', { name: /sign in/i }).first().click(); });
const left = await page.waitForFunction(() => !location.pathname.startsWith('/auth/login') || location.pathname.startsWith('/auth/2fa'), { timeout: 120000 }).then(() => true).catch(() => false);
console.log('left login', left, 'url', page.url());
if (!left) {
  const text = await timerText(page);
  console.log('login page text:', text.slice(-400));
  throw new Error('login failed');
}
console.log('LOGIN_OK', page.url());

await page.goto(`https://client.falixnodes.net/timer?id=${SERVER_ID}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await sleep(3000);
console.log('timer url', page.url());
const t2 = await solve(page, 90000);
console.log('timer turnstile', t2);
const before = await timerText(page);
const beforeSec = parseTimer(before);
console.log('TIMER_BEFORE', beforeSec);
await page.getByRole('button', { name: /add time|添加时间/i }).first().click({ timeout: 15000 });
await sleep(5000);
await page.goto(`https://client.falixnodes.net/timer?id=${SERVER_ID}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await sleep(3000);
const after = await timerText(page);
const afterSec = parseTimer(after);
console.log('TIMER_AFTER', afterSec, 'delta', afterSec - beforeSec);
if (beforeSec < 0 || afterSec <= beforeSec) throw new Error('timer not extended');
console.log('EXTEND_OK');
await browser.close().catch(() => {});
process.exit(0);
