import puppeteer from 'puppeteer-core';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const HOOK = `(function() {
  if (window.self === window.top) return;
  try {
    const orig = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(init) {
      const sr = orig.call(this, init);
      if (sr) {
        window.__lastShadow = sr;
        const check = () => {
          const cb = sr.querySelector('input[type="checkbox"]');
          if (cb) {
            const r = cb.getBoundingClientRect();
            if (r.width > 0) {
              window.__turnstile_data = { xRatio: (r.left + r.width / 2) / window.innerWidth, yRatio: (r.top + r.height / 2) / window.innerHeight };
              return true;
            }
          }
          return false;
        };
        if (!check()) { const obs = new MutationObserver(() => { if (check()) obs.disconnect(); }); obs.observe(sr, { childList: true, subtree: true }); }
      }
      return sr;
    };
  } catch (e) {}
})();`;

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome-stable',
  headless: false,
  args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--window-size=1280,800', '--lang=en-US', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  defaultViewport: { width: 1280, height: 800 },
});
const page = (await browser.pages())[0];
page.on('console', m => { if (/turnstile|error|captcha/i.test(m.text()) || (m.location().url || '').includes('challenges.')) console.log('CONSOLE', (m.location().url || '').slice(0, 40), m.text().slice(0, 200)); });
await page.evaluateOnNewDocument(HOOK);

const glInfo = await page.evaluate(() => {
  const g = document.createElement('canvas').getContext('webgl');
  if (!g) return 'no webgl';
  const ext = g.getExtension('WEBGL_debug_renderer_info');
  return JSON.stringify({ vendor: g.getParameter(g.VENDOR), renderer: g.getParameter(g.RENDERER), unmaskedV: ext ? g.getParameter(ext.UNMASKED_VENDOR_WEBGL) : null, unmaskedR: ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null });
});
console.log('GL_INFO', glInfo);

await page.goto('https://client.falixnodes.net/auth/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForSelector('.cf-turnstile', { timeout: 25000 }).catch(() => {});
await sleep(5000);

for (let i = 0; i < 5; i++) {
  const tok = await page.evaluate(() => { const el = document.querySelector('input[name="cf-turnstile-response"]'); return el && el.value ? el.value.length : 0; });
  console.log(`iter ${i} before token=${tok}`);
  if (tok > 0) break;
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    const info = await f.evaluate(() => {
      const sr = window.__lastShadow;
      if (!sr) return { data: window.__turnstile_data, txt: 'no sr ref' };
      const links = [...sr.querySelectorAll('a')].map(a => ({ text: a.textContent.trim(), href: a.href }));
      return { data: window.__turnstile_data, txt: (sr.textContent || '').replace(/\s+/g, ' ').slice(0, 200), links };
    }).catch(e => ({ err: e.message }));
    console.log(`iter ${i} shadow:`, JSON.stringify(info));
    if (!info.data) continue;
    const el = await f.frameElement().catch(() => null);
    const box = el ? await el.boundingBox().catch(() => null) : null;
    if (box) {
      const x = box.x + box.width * info.data.xRatio, y = box.y + box.height * info.data.yRatio;
      const client = await page.createCDPSession();
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await sleep(80);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await client.detach().catch(() => {});
      console.log(`iter ${i} clicked ${Math.round(x)},${Math.round(y)}`);
    }
  }
  await sleep(5000);
}
const endTok = await page.evaluate(() => { const el = document.querySelector('input[name="cf-turnstile-response"]'); return el && el.value ? el.value.length : 0; });
console.log('FINAL_TOKEN', endTok);
await browser.close();
