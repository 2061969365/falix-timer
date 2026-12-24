import puppeteer from 'puppeteer-core';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const CELL_OS = process.env.CELL_OS || 'linux';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

const INJECTED = `(function() {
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
  } catch (e) {}
})();`;

const args = ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--window-size=1280,800', '--lang=en-US'];
if (CELL_OS === 'windows') args.push('--user-agent=' + UA);

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome-stable',
  headless: false,
  args,
  defaultViewport: { width: 1280, height: 800 },
});
const [page] = await browser.pages();
if (CELL_OS === 'windows') {
  await page.setUserAgent(UA, {
    brands: [
      { brand: 'Google Chrome', version: '159' },
      { brand: 'Chromium', version: '159' },
      { brand: 'Not_A Brand', version: '24' },
    ],
    fullVersion: '159.0.8154.112',
    platform: 'Windows',
    platformVersion: '10.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  });
}
await page.evaluateOnNewDocument(INJECTED);
await page.goto('https://www.cloudflare.com/cdn-cgi/trace', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
const trace = await page.evaluate(() => document.body.innerText).catch(() => '');
console.log('TRACE ip=' + (trace.match(/ip=([^\s]+)/) || [])[1] + ' loc=' + (trace.match(/loc=([^\s]+)/) || [])[1] + ' warp=' + (trace.match(/warp=([^\s]+)/) || [])[1]);

await page.goto('https://client.falixnodes.net/auth/login', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(e => console.log('goto err', e.message));
await page.waitForSelector('.cf-turnstile', { timeout: 25000 }).catch(() => {});
await sleep(6000);

let finalToken = 0;
for (let i = 0; i < 10; i++) {
  const token = await page.evaluate(() => { const el = document.querySelector('input[name="cf-turnstile-response"]'); return el ? (el.value || '').length : 0; });
  if (token > 0) { console.log('TOKEN_OK iter=' + i + ' len=' + token); finalToken = token; break; }
  let clicked = false;
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    const data = await f.evaluate(() => window.__turnstile_data).catch(() => null);
    if (!data) continue;
    const el = await f.frameElement().catch(() => null);
    const box = el ? await el.boundingBox().catch(() => null) : null;
    if (box) {
      const x = box.x + box.width * data.xRatio, y = box.y + box.height * data.yRatio;
      const client = await page.createCDPSession();
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sleep(80);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await client.detach().catch(() => {});
      console.log(`iter ${i}: click ${Math.round(x)},${Math.round(y)}`);
      clicked = true;
      break;
    }
  }
  if (!clicked) console.log(`iter ${i}: no hook data`);
  await sleep(3000);
}
if (!finalToken) {
  finalToken = await page.evaluate(() => { const el = document.querySelector('input[name="cf-turnstile-response"]'); return el ? (el.value || '').length : 0; });
}
console.log('RESULT', JSON.stringify({ os: CELL_OS, tokenLen: finalToken, pass: finalToken > 20 }));
await page.screenshot({ path: `result-${CELL_OS}.png` }).catch(() => {});
await browser.close();
process.exit(0);
