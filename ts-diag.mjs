import puppeteer from 'puppeteer-core';
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).trim(); } catch (e) { return 'ERR:' + e.message; } };

const HOOK = `(function() {
  window.__tsEvents = [];
  window.__hookInfo = [];
  if (window.self === window.top) return;
  try {
    const orig = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(init) {
      const sr = orig.call(this, init);
      if (sr) {
        const rec = e => {
          if (window.__tsEvents.length < 200) window.__tsEvents.push({ t: Math.round(performance.now()), type: e.type, tgt: e.target && e.target.tagName, btn: e.button, bts: e.buttons, cx: Math.round(e.clientX), cy: Math.round(e.clientY), sx: e.screenX, dx: e.clientX ? Math.round(e.screenX - e.clientX) : null, tr: e.isTrusted, pt: e.pointerType });
        };
        for (const ev of ['pointermove','pointerdown','mousedown','pointerup','mouseup','click','focusin']) sr.addEventListener(ev, rec, true);
        const check = () => {
          const cb = sr.querySelector('input[type="checkbox"]');
          if (cb) {
            const r = cb.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && window.innerWidth > 0) {
              window.__turnstile_data = { xRatio: (r.left + r.width / 2) / window.innerWidth, yRatio: (r.top + r.height / 2) / window.innerHeight };
              window.__hookInfo = [{ innerW: window.innerWidth, innerH: window.innerHeight, cbRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }];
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

async function dumpState(page, tag) {
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    const st = await f.evaluate(() => ({ hasFocus: document.hasFocus(), vis: document.visibilityState, data: window.__turnstile_data, hookInfo: window.__hookInfo, evs: (window.__tsEvents || []).slice(-20) })).catch(e => ({ err: e.message }));
    console.log(`[${tag}] frame state:`, JSON.stringify(st));
  }
  const mainSt = await page.evaluate(() => ({ hasFocus: document.hasFocus(), innerW: window.innerWidth, innerH: window.innerHeight, outerW: window.outerWidth, outerH: window.outerHeight, screenX: window.screenX, screenY: window.screenY, screenW: window.screen.width, screenH: window.screen.height })).catch(() => ({}));
  console.log(`[${tag}] main state:`, JSON.stringify(mainSt));
}

function focusChromeWindow() {
  const list = sh('xdotool', ['search', '--onlyvisible', '--name', 'Chrome']);
  console.log('xdotool search Chrome:', list);
  const wids = list.split('\n').map(s => s.trim()).filter(Boolean);
  if (wids.length) {
    const wid = wids[wids.length - 1];
    console.log('windowactivate', wid, sh('xdotool', ['windowactivate', '--sync', wid]));
    console.log('windowfocus', wid, sh('xdotool', ['windowfocus', wid]));
    console.log('windowgeometry', sh('xdotool', ['getwindowgeometry', wid]));
  }
  console.log('getactivewindow', sh('xdotool', ['getactivewindow']));
  console.log('getmouselocation', sh('xdotool', ['getmouselocation']));
}

async function getIframeBox(page) {
  return page.evaluate(() => {
    const els = [...document.querySelectorAll('.cf-turnstile, iframe')];
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (r.width >= 200 && r.height >= 50 && (el.tagName === 'IFRAME' ? /challenges/.test(el.src || '') || true : true) && r.width < 600) return { x: r.x, y: r.y, w: r.width, h: r.height, tag: el.tagName };
    }
    return null;
  });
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
  await dumpState(page, name + '-pre');

  for (let i = 0; i < 6; i++) {
    const tok = await getToken(page);
    if (tok > 0) { console.log(`[${name}] TOKEN OK len=${tok} after ${i} clicks`); await page.screenshot({ path: `stage-${name}-pass.png` }); await page.close(); return true; }
    // get fresh iframe box from frame element
    let target = null;
    for (const f of page.frames()) {
      if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
      const data = await f.evaluate(() => window.__turnstile_data).catch(() => null);
      const el = await f.frameElement().catch(() => null);
      const box = el ? await el.boundingBox().catch(() => null) : null;
      if (box) {
        const rx = data ? data.xRatio : 0.09, ry = data ? data.yRatio : 0.5;
        target = { x: box.x + box.width * rx, y: box.y + box.height * ry, box };
        break;
      }
    }
    if (!target) { console.log(`[${name}] iter ${i}: no iframe target`); await sleep(2000); continue; }
    console.log(`[${name}] iter ${i} click at ${target.x.toFixed(1)},${target.y.toFixed(1)} box=${JSON.stringify(target.box)}`);

    if (mode === 'cdp-plain') {
      const client = await page.createCDPSession();
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await sleep(80);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 });
      await client.detach().catch(() => {});
    } else if (mode === 'xdotool') {
      if (i === 0 || i === 3) focusChromeWindow();
      // compute screen coords: get Chrome content offset via xdotool geometry + chrome outer/inner delta
      const m = await page.evaluate(() => ({ ox: window.screenX, oy: window.screenY, oh: window.outerHeight, ih: window.innerHeight, dpr: window.devicePixelRatio }));
      // outer position (window.screenX/Y is outer window top-left in CSS px)
      const sx = Math.round(m.ox + target.x);
      const sy = Math.round(m.oy + (m.oh - m.ih) + target.y);
      console.log(`[${name}] xdotool screen coords ${sx},${sy} (outer=${m.ox},${m.oy} chromeTop=${m.oh - m.ih})`);
      console.log('mousemove ret', sh('xdotool', ['mousemove', String(sx - 80), String(sy + 40)]));
      await sleep(200);
      sh('xdotool', ['mousemove', String(sx - 30), String(sy + 15)]);
      await sleep(150);
      sh('xdotool', ['mousemove', String(sx), String(sy)]);
      await sleep(200);
      console.log('click ret', sh('xdotool', ['click', '1']));
      console.log('mouse loc after', sh('xdotool', ['getmouselocation']));
    }
    for (let k = 0; k < 3; k++) { await sleep(1000); const t2 = await getToken(page); if (t2 > 0) break; }
    const tNow = await getToken(page);
    console.log(`[${name}] after click ${i + 1} token=${tNow}`);
    if (i === 0 || tNow > 0) await dumpState(page, `${name}-after${i + 1}`);
    if (i === 1) await page.screenshot({ path: `stage-${name}-after2.png` }).catch(() => {});
  }
  console.log(`[${name}] FAILED, final token=${await getToken(page)}`);
  await page.screenshot({ path: `stage-${name}-fail.png` }).catch(() => {});
  await page.close();
  return false;
}

console.log('xdotool version:', sh('xdotool', ['version']));
await runStage('A', 'cdp-plain');
await runStage('B', 'xdotool');
await browser.close();
process.exit(0);
