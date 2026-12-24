import puppeteer from 'puppeteer-core';
import { execFileSync } from 'child_process';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).trim(); } catch (e) { return 'ERR:' + e.message; } };

const HOOK = `(function() {
  window.__tsEvents = [];
  window.__turnstile_data = null;
  if (window.self === window.top) return;
  try {
    const orig = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(init) {
      const sr = orig.call(this, init);
      if (sr) {
        const rec = e => {
          window.__tsEvents.push({ t: Math.round(performance.now()), type: e.type, tgt: e.target && e.target.tagName, bts: e.buttons, cx: Math.round(e.clientX), cy: Math.round(e.clientY), sx: Math.round(e.screenX), sy: Math.round(e.screenY) });
        };
        for (const ev of ['pointermove','mousemove','pointerdown','mousedown','pointerup','mouseup','click']) sr.addEventListener(ev, rec, true);
        const check = () => {
          const cb = sr.querySelector('input[type="checkbox"]');
          if (cb) {
            const r = cb.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && window.innerWidth > 0) {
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
  args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled', '--window-size=1280,800', '--lang=en-US'],
  defaultViewport: { width: 1280, height: 800 },
});

const getToken = async page => page.evaluate(() => { const el = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'); return el && el.value ? el.value.length : 0; }).catch(() => -1);

function focusChromeWindow() {
  const list = sh('xdotool', ['search', '--onlyvisible', '--name', 'Chrome']);
  const wids = list.split('\n').map(s => s.trim()).filter(Boolean);
  if (wids.length) {
    const wid = wids[wids.length - 1];
    sh('xdotool', ['windowactivate', '--sync', wid]);
    sh('xdotool', ['windowfocus', wid]);
  }
}

async function getTarget(page) {
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    const data = await f.evaluate(() => window.__turnstile_data).catch(() => null);
    const el = await f.frameElement().catch(() => null);
    const box = el ? await el.boundingBox().catch(() => null) : null;
    if (box) {
      const rx = data ? data.xRatio : 0.09, ry = data ? data.yRatio : 0.5;
      return { x: box.x + box.width * rx, y: box.y + box.height * ry, box, lx: box.width * rx, ly: box.height * ry };
    }
  }
  return null;
}

async function getIframeEvents(page) {
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    const evs = await f.evaluate(() => { const e = window.__tsEvents || []; window.__tsEvents = []; return e; }).catch(() => []);
    return evs;
  }
  return [];
}

async function runStage(name, mode) {
  const page = await browser.newPage();
  await page.bringToFront();
  await page.evaluateOnNewDocument(HOOK);
  await page.goto('https://client.falixnodes.net/auth/login', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('.cf-turnstile', { timeout: 30000 }).catch(() => {});
  await sleep(5000);
  console.log(`\n======== STAGE ${name} (${mode}) ========`);
  focusChromeWindow();

  // calibration state for xdotool
  let calSx = null, calSy = null;

  for (let i = 0; i < 6; i++) {
    const tok = await getToken(page);
    if (tok > 0) { console.log(`[${name}] TOKEN OK len=${tok} before click ${i}`); await page.screenshot({ path: `stage-${name}-pass.png` }); await page.close(); return true; }
    const t = await getTarget(page);
    if (!t) { console.log(`[${name}] no target`); await sleep(2000); continue; }
    await getIframeEvents(page); // clear

    if (mode === 'cdp') {
      const client = await page.createCDPSession();
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: t.x, y: t.y, button: 'left', clickCount: 1 });
      await sleep(80);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: t.x, y: t.y, button: 'left', clickCount: 1 });
      await client.detach().catch(() => {});
    } else if (mode === 'xdotool') {
      if (i === 0) focusChromeWindow();
      // initial guess: outer window top-left from window.screenX/Y; viewport top offset via CDP Browser.getWindowBounds or fallback 85px
      if (calSx === null) {
        const m = await page.evaluate(() => ({ sx: window.screenX, sy: window.screenY }));
        // Chrome on Linux without maximize: outer y=10, viewport starts around outer top + (outerHeight - innerHeight_unemulated). Estimate inner unemulated via visualViewport or just 80px; closed loop fixes it.
        calSx = m.sx + t.x;
        calSy = m.sy + 80 + t.y;
      }
      // closed-loop move calibration (up to 2 rounds)
      for (let c = 0; c < 2; c++) {
        sh('xdotool', ['mousemove', String(Math.round(calSx)), String(Math.round(calSy))]);
        await sleep(300);
        const evs = await getIframeEvents(page);
        const mv = evs.filter(e => e.type === 'pointermove' || e.type === 'mousemove').pop();
        if (mv) {
          const dx = t.lx - mv.cx, dy = t.ly - mv.cy;
          calSx += dx; calSy += dy;
          console.log(`[${name}] cal round ${c}: screen(${Math.round(calSx - dx)},${Math.round(calSy - dy)}) -> iframe client(${mv.cx},${mv.cy}) want(${Math.round(t.lx)},${Math.round(t.ly)}) adjust(${Math.round(dx)},${Math.round(dy)})`);
          if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) break;
        } else {
          console.log(`[${name}] cal round ${c}: NO pointermove seen in iframe (screen ${Math.round(calSx)},${Math.round(calSy)}), nudging screenY +20`);
          calSy += 20;
        }
      }
      await getIframeEvents(page);
      sh('xdotool', ['mousemove', String(Math.round(calSx)), String(Math.round(calSy))]);
      await sleep(150);
      sh('xdotool', ['mousedown', '1']);
      await sleep(90);
      sh('xdotool', ['mouseup', '1']);
    }

    for (let k = 0; k < 3; k++) { await sleep(1000); if (await getToken(page) > 0) break; }
    const evs = await getIframeEvents(page);
    console.log(`[${name}] after click ${i + 1} token=${await getToken(page)} evs=${JSON.stringify(evs.filter(e => e.type !== 'pointermove' && e.type !== 'mousemove').slice(-12))}`);
  }
  console.log(`[${name}] FAILED, final token=${await getToken(page)}`);
  await page.screenshot({ path: `stage-${name}-fail.png` }).catch(() => {});
  await page.close();
  return false;
}
function targetY(t) { return t.y; }

console.log('Chrome:', await browser.version());
await runStage('A', 'cdp');
await runStage('B', 'xdotool');
await browser.close();
process.exit(0);
