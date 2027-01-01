#!/usr/bin/env python3
"""Falix 自动续期（Camoufox 版）：Cloudflare Turnstile 在 GitHub Actions 上用 Camoufox 指纹浏览器通过。"""
import html
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

from camoufox.sync_api import Camoufox

LOGIN_URL = "https://client.falixnodes.net/auth/login"
COOKIES_PATH = os.environ.get("COOKIES_PATH") or "cookies.json"
SKIP_COOKIES = (os.environ.get("SKIP_COOKIES") or "").strip().lower() == "true"
TG_TOKEN = os.environ.get("TG_TOKEN")
TG_CHAT_ID = os.environ.get("TG_CHAT_ID")
SHOT_DIR = Path("/tmp/ss")
SHOT_DIR.mkdir(parents=True, exist_ok=True)
CAP_SECONDS = 168 * 3600

START = time.time()
CURRENT_TAG = ""
SHOT_PREFIX = ""


def log(msg):
    print(f"[{int(time.time() - START)}s] {msg}", flush=True)


def sleep_s(sec):
    time.sleep(sec)


def tg(text):
    if not TG_TOKEN or not TG_CHAT_ID:
        return
    try:
        payload = json.dumps({
            "chat_id": TG_CHAT_ID,
            "text": text,
            "parse_mode": "HTML",
        }).encode("utf-8")
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{TG_TOKEN}/sendMessage",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        urllib.request.urlopen(req, timeout=10).read()
    except Exception as e:
        log(f"TG 通知失败: {e}")


def get_accounts():
    out, seen = [], set()

    def add(acc):
        if not isinstance(acc, dict):
            return False
        email, pw, sid = acc.get("email"), acc.get("password"), acc.get("serverId")
        if not email or not pw or sid is None or str(sid) == "":
            return False
        key = str(sid)
        if key in seen:
            return False
        seen.add(key)
        out.append(acc)
        return True

    try:
        raw = json.loads(os.environ.get("FALIX_ACCOUNTS") or "[]")
        if isinstance(raw, list):
            for x in raw:
                if not add(x):
                    log("FALIX_ACCOUNTS: 跳过无效或 serverId 重复的条目")
    except Exception as e:
        log(f"FALIX_ACCOUNTS 解析失败: {e}")

    em = os.environ.get("FALIX_EMAIL")
    pw = os.environ.get("FALIX_PASSWORD")
    sid = os.environ.get("FALIX_SERVER_ID")
    if em and sid:
        if not pw:
            log("单账号 secrets 缺少 FALIX_PASSWORD，跳过")
        elif not add({"email": em, "password": pw, "serverId": sid, "label": "default"}):
            log("单账号 secrets 与 FALIX_ACCOUNTS serverId 重复，跳过")
    return out


def shot(page, name):
    try:
        path = str(SHOT_DIR / f"{SHOT_PREFIX}{name}.png")
        page.screenshot(path=path, full_page=False, timeout=15000)
        log(f"shot:{name}")
    except Exception as e:
        log(f"shot {name} 失败: {e}")


def read_cookie_store():
    try:
        if Path(COOKIES_PATH).exists():
            o = json.loads(Path(COOKIES_PATH).read_text(encoding="utf-8"))
            if isinstance(o, dict):
                return o
    except Exception as e:
        log(f"读取 cookie 失败: {e}")
    return {}


def write_cookie_store(store):
    try:
        Path(COOKIES_PATH).write_text(json.dumps(store, indent=2), encoding="utf-8")
    except Exception as e:
        log(f"写 cookie 失败: {e}")


def clean_cookies(cookies):
    cleaned = []
    for c in cookies:
        dom = c.get("domain") or ""
        if "falixnodes.net" not in dom:
            continue
        item = {}
        for k in ("name", "value", "domain", "path", "httpOnly", "secure"):
            if k in c and c[k] is not None:
                item[k] = c[k]
        if "path" not in item:
            item["path"] = "/"
        exp = c.get("expires")
        if isinstance(exp, (int, float)) and exp > 0:
            item["expires"] = exp
        ss = c.get("sameSite")
        if isinstance(ss, str):
            m = {"strict": "Strict", "lax": "Lax", "none": "None"}.get(ss.lower())
            if m:
                item["sameSite"] = m
        if item.get("name") and item.get("value") is not None:
            cleaned.append(item)
    return cleaned


def save_cookies(context, key):
    try:
        all_c = context.cookies()
        mine = [c for c in all_c if "falixnodes.net" in (c.get("domain") or "")]
        store = read_cookie_store()
        store[str(key)] = mine
        write_cookie_store(store)
        log(f"已保存 {len(mine)} 个 cookie")
    except Exception as e:
        log(f"保存 cookie 失败: {e}")


def clear_storage(page, context):
    try:
        context.clear_cookies()
    except Exception:
        pass
    try:
        page.goto("https://client.falixnodes.net/", wait_until="domcontentloaded", timeout=20000)
        page.evaluate("""async () => {
            try { localStorage.clear(); sessionStorage.clear(); } catch (e) {}
            if (window.indexedDB && indexedDB.databases) {
                const dbs = await indexedDB.databases();
                for (const d of dbs) { if (d.name) indexedDB.deleteDatabase(d.name); }
            }
        }""")
    except Exception:
        pass


TOKEN_LEN_JS = """() => {
    const el = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
    return el && el.value ? el.value.length : 0;
}"""

TS_BOX_JS = """() => {
    const cands = [...document.querySelectorAll('.cf-turnstile, iframe')];
    for (const el of cands) {
        const r = el.getBoundingClientRect();
        if (r.width >= 200 && r.width <= 420 && r.height >= 30 && r.height <= 120) {
            if (el.tagName === 'IFRAME' || String(el.className).includes('cf-turnstile')) {
                return { x: r.x, y: r.y, w: r.width, h: r.height };
            }
        }
    }
    return null;
}"""


def solve_turnstile(page, timeout_s=60):
    end = time.time() + timeout_s
    attempt = 0
    log("[turnstile] 等待自动/点击通过...")
    while time.time() < end:
        try:
            tlen = page.evaluate(TOKEN_LEN_JS)
            if tlen > 20:
                log(f"[turnstile] 已通过 token len={tlen}")
                return True
            box = page.evaluate(TS_BOX_JS)
            if box:
                # 复选框左侧区域（已实测 Camoufox 可过）
                offset_x = 27 if attempt % 3 != 2 else 96
                x = box["x"] + offset_x
                y = box["y"] + box["h"] / 2
                try:
                    page.mouse.move(x - 50, y + 25, steps=8)
                    sleep_s(0.15)
                    page.mouse.move(x, y, steps=6)
                    sleep_s(0.15)
                    page.mouse.click(x, y)
                except Exception as e:
                    log(f"[turnstile] click err: {e}")
                log(f"[turnstile] 点击 ({int(x)},{int(y)}) attempt={attempt + 1}")
                attempt += 1
                # 每次点击后给验证留时间
                for _ in range(5):
                    sleep_s(1.2)
                    tlen = page.evaluate(TOKEN_LEN_JS)
                    if tlen > 20:
                        log(f"[turnstile] 已通过 token len={tlen}")
                        return True
            else:
                sleep_s(2)
        except Exception as e:
            log(f"[turnstile] 轮询异常: {e}")
            sleep_s(2)
    log("[turnstile] 超时未通过")
    return False


def fill_react_input(page, selector, value, label):
    # 等 React hydration（Firefox 隔离世界可能看不到 __reactProps$，最多等 3s）
    end = time.time() + 3
    while time.time() < end:
        ready = page.evaluate("""(sel) => {
            for (const part of sel.split(',')) {
                const el = document.querySelector(part.trim());
                if (el && Object.keys(el).some(k => k.startsWith('__reactProps$'))) return true;
            }
            return false;
        }""", selector)
        if ready:
            break
        sleep_s(0.25)
    ok = page.evaluate("""({sel, v}) => {
        let el = null;
        for (const part of sel.split(',')) {
            const e = document.querySelector(part.trim());
            if (e && e.getBoundingClientRect().width > 0) { el = e; break; }
        }
        if (!el) {
            for (const part of sel.split(',')) {
                const e = document.querySelector(part.trim());
                if (e) { el = e; break; }
            }
        }
        if (!el) return 'not-found';
        const desc = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        if (!desc || !desc.set) return 'no-setter';
        const tracker = el._valueTracker;
        if (tracker) tracker.setValue('');
        desc.set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value === v ? 'ok' : 'mismatch:' + el.value.length;
    }""", {"sel": selector, "v": value})
    log(f"{label} fill: {ok}")
    return ok == "ok"


def click_btn(page, patterns):
    """点击文本匹配任一正则的可见按钮，返回按钮文本或 None。精确优先，避免误点 Restart。"""
    return page.evaluate("""(pats) => {
        const regs = pats.map(p => new RegExp(p, 'i'));
        const vis = e => {
            const r = e.getBoundingClientRect();
            const s = getComputedStyle(e);
            return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
        };
        const btns = [...document.querySelectorAll('button')].filter(vis).filter(b => !b.disabled);
        for (const reg of regs) {
            for (const b of btns) {
                const t = (b.innerText || b.textContent || '').trim();
                if (reg.test(t)) { b.click(); return t; }
            }
        }
        return null;
    }""", patterns)


GET_STATUS_JS = """() => {
    function w(root) {
      const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = it.nextNode())) {
        const t = n.textContent.trim().toLowerCase();
        if (t==='offline'||t==='离线'||t==='已停止') return 'offline';
        if (t==='starting'||t==='启动中'||t==='正在启动') return 'starting';
        if (t==='online'||t==='running'||t==='在线'||t==='运行中') return 'online';
      }
      return null;
    }
    const trig = document.querySelector('[class*="serverTrigger"]');
    if (trig) {
      const t = (trig.innerText || trig.textContent || '').trim().toLowerCase();
      if (/offline|离线|已停止/.test(t)) return 'offline';
      if (/starting|启动中|正在启动/.test(t)) return 'starting';
      if (/online|running|在线|运行中/.test(t)) return 'online';
    }
    for (const s of ['.server-status','[class*="status"]','[class*="badge"]','.badge'])
      for (const el of document.querySelectorAll(s)) { const r=w(el); if(r) return r; }
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll('[class*="notif"],[class*="upgrade"],[class*="banner"],[class*="premium"],[class*="Premium"]').forEach(e => e.remove());
    return w(clone) || 'unknown';
}"""


def get_status(page):
    try:
        return page.evaluate(GET_STATUS_JS)
    except Exception:
        return "unknown"


GET_TIME_JS = """() => {
    function parseFrom(text) {
        const m = text.match(/(\\d{1,3})\\s*(?:hours?|小时)\\D+(\\d{1,2})\\s*(?:minutes?|分钟|分)\\D+(\\d{1,2})\\s*(?:seconds?|秒)/i);
        if (m) return (+m[1])*3600 + (+m[2])*60 + (+m[3]);
        return -1;
    }
    let best = -1;
    const all = [...document.querySelectorAll('div,span,p,h1,h2,h3,strong')];
    for (const el of all) {
        const t = (el.textContent || '').trim();
        if (t.length > 120 || !/hour|小时|hr|h/i.test(t)) continue;
        const v = parseFrom(t);
        if (v >= 0 && (best < 0 || v > best)) best = v;
    }
    if (best >= 0) return best;
    for (const el of all) {
        if (el.children.length > 2) continue;
        const t = (el.textContent || '').trim();
        const m = t.match(/\\b(\\d{2,3}):(\\d{2}):(\\d{2})\\b/);
        if (m) {
            const v = (+m[1])*3600 + (+m[2])*60 + (+m[3]);
            if (v > best) best = v;
        }
    }
    return best;
}"""


def get_remaining_time(page):
    try:
        return int(page.evaluate(GET_TIME_JS))
    except Exception:
        return -1


def do_start(page, last_power):
    for rnd in range(1, 4):
        log(f"--- round {rnd}/3 ---")
        last_power["status"] = 0
        last_power["error"] = ""
        clicked = click_btn(page, [r"^start$", r"^启动$"])
        if not clicked:
            log("no start btn")
            break
        log(f"click start ok ({clicked})")
        sleep_s(1.5)
        shot(page, f"start_clicked_r{rnd}")
        if last_power["status"] == 402:
            msg = last_power["error"] or "HTTP 402"
            log(f"start blocked (402): {msg}")
            log(f"::warning::Falix 启动被拒: {msg}")
            return "blocked"

        ad_clicked = False
        for w in range(40):
            sleep_s(0.5)
            if last_power["status"] == 402:
                msg = last_power["error"] or "HTTP 402"
                log(f"start blocked (402): {msg}")
                log(f"::warning::Falix 启动被拒: {msg}")
                return "blocked"
            if w % 4 == 3:
                st = get_status(page)
                if st in ("starting", "online"):
                    log(f"server already {st}")
                    return st
            ap = click_btn(page, [r"watch ad", r"观看广告", r"看广告"])
            if ap:
                sleep_s(1)
                click_btn(page, [r"watch ad", r"观看广告", r"看广告"])
                shot(page, f"ad_{rnd}")
                log("click watch ad ok")
                ad_clicked = True
                break

        has_media = False
        try:
            has_media = page.evaluate("() => !!(document.querySelector('video') || document.querySelector('.vjs-big-play-button'))")
        except Exception:
            pass
        if ad_clicked or has_media:
            sleep_s(2)
            try:
                page.evaluate("""() => {
                    const v = document.querySelector('video');
                    if (v) { v.play().catch(()=>{}); return; }
                    const vjs = document.querySelector('.vjs-big-play-button');
                    if (vjs) vjs.click();
                }""")
            except Exception:
                pass

        log("waiting up to 30s for start...")
        for s in range(1, 7):
            sleep_s(5)
            st = get_status(page)
            log(f"{s*5}/30s status={st}")
            if st in ("starting", "online"):
                return st
            if last_power["status"] == 402:
                msg = last_power["error"] or "HTTP 402"
                log(f"::warning::Falix 启动被拒: {msg}")
                return "blocked"

        try:
            page.reload(wait_until="domcontentloaded", timeout=30000)
        except Exception:
            pass
        sleep_s(2)
        st = get_status(page)
        log(f"status after reload: {st}")
        shot(page, f"round{rnd}_{st}")
        if st in ("starting", "online"):
            return st
    return get_status(page)


def do_extend(page, read_time):
    log("=== TIMER EXTEND ===")
    timer_url = page.url
    last_known = -1
    total_gain = 0

    for attempt in range(1, 4):
        try:
            page.goto(timer_url, wait_until="domcontentloaded", timeout=45000)
        except Exception:
            pass
        sleep_s(3)
        try:
            page.evaluate("""() => {
                const btns = [...document.querySelectorAll('button')];
                const accept = btns.find(b => /Accept all|接受全部|接受所有/.test(b.textContent || ''));
                if (accept) accept.click();
            }""")
        except Exception:
            pass
        sleep_s(1)

        before = read_time(page)
        if before >= CAP_SECONDS - 3600:
            log(f"timer already near cap before extend ({before}s), skip")
            return "capped"

        t_ok = solve_turnstile(page, 60)
        log(f"timer turnstile ok={t_ok} (attempt {attempt})")
        shot(page, f"timer_{attempt}_turnstile")

        if before >= 0:
            last_known = before
        log(f"timer before click (attempt {attempt}): {before}s")

        tp = click_btn(page, [r"^\+?\s*add time$", r"^添加时间$"])
        if not tp:
            on_login = "/auth/login" in page.url or page.evaluate("() => !!document.querySelector('input[type=email], input[name=email]')")
            log(f"no extend button found (onLogin={on_login})")
            shot(page, "timer_no_btn")
            return "login" if on_login else "no_btn"
        log(f"click add time ok (attempt {attempt})")
        sleep_s(5)
        shot(page, f"timer_add_{attempt}")

        try:
            page.goto(timer_url, wait_until="domcontentloaded", timeout=45000)
        except Exception:
            pass
        sleep_s(3)
        after = read_time(page)
        log(f"timer after click (attempt {attempt}): {after}s")
        shot(page, f"timer_after_{attempt}")

        if before >= 0 and after > before:
            total_gain += after - before
            log(f"timer extend success (gain={after - before}s, total={total_gain}s)")
        if after >= CAP_SECONDS - 3600:
            log(f"timer near cap (~{after // 3600}h), stop")
            return "ok" if total_gain > 0 else "capped"
        if after >= 0:
            last_known = after
        if after <= before and total_gain > 0:
            log(f"timer not increased on attempt {attempt}, stop")
            break
        log(f"timer not increased on attempt {attempt}, retrying...")

    return "ok" if total_gain > 0 else f"unconfirmed(lastKnown={last_known})"


def run_account(page, acc, idx, total, tag):
    global SHOT_PREFIX
    SHOT_PREFIX = f"a{idx}_"
    context = page.context
    email, password, sid = acc["email"], acc["password"], str(acc["serverId"])
    server_url = f"https://client.falixnodes.net/server/{sid}/console"
    timer_url = f"https://client.falixnodes.net/timer?id={sid}"
    log(f"\n=== {tag} ===")

    last_power = {"status": 0, "error": ""}
    timer_info = {"ts": 0.0}

    def read_time(p):
        t = get_remaining_time(p)
        if t >= 0:
            return t
        if timer_info["ts"] > 0:
            return max(0, int(timer_info["ts"] - time.time()))
        return -1

    def on_response(res):
        try:
            u = res.url
            m = res.request.method
            if "/console/power" in u or "timer/extend" in u or "public/servers" in u and "timer" in u:
                body = ""
                try:
                    ct = res.headers.get("content-type", "")
                    if "json" in ct:
                        j = res.json()
                        body = json.dumps(j, ensure_ascii=False)[:300]
                        if isinstance(j, dict):
                            if "/console/power" in u:
                                last_power["status"] = res.status
                                last_power["error"] = str(j.get("error") or "")
                            if isinstance(j.get("timer"), (int, float)) and j["timer"] > 1_000_000_000:
                                timer_info["ts"] = float(j["timer"])
                    else:
                        body = res.text()[:200]
                except Exception:
                    pass
                log(f"API {m} {res.status} {u[:130]} {body}")
        except Exception:
            pass

    page.on("response", on_response)
    page.set_default_timeout(30000)

    try:
        logged_in = False
        loaded = False
        if not SKIP_COOKIES:
            cookies = read_cookie_store().get(str(sid))
            if isinstance(cookies, list) and cookies:
                try:
                    context.add_cookies(clean_cookies(cookies))
                    loaded = True
                    log(f"已加载 {len(cookies)} 个 cookie")
                except Exception as e:
                    log(f"加载 cookie 失败: {e}")
        else:
            log("SKIP_COOKIES=true，忽略缓存 cookie")

        if loaded:
            try:
                page.goto(server_url, wait_until="domcontentloaded", timeout=30000)
            except Exception:
                pass
            end = time.time() + 20
            while time.time() < end:
                stt = page.evaluate("""() => ({
                    login: !!document.querySelector('input[name="email"], input[type="email"]'),
                    cons: !!document.querySelector('[class*="console-btn"], [class*="serverTrigger"]')
                })""")
                if stt["login"] or stt["cons"]:
                    break
                sleep_s(0.5)
            sleep_s(1)
            on_login = "/auth/login" in page.url or stt["login"]
            if not on_login and stt["cons"]:
                log("cookie 有效，直接进入控制台")
                logged_in = True
            else:
                log("cookie 已过期，需要重新登录")

        if not logged_in:
            context.clear_cookies()
            for attempt in range(2):
                try:
                    page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=45000)
                except Exception:
                    sleep_s(2)
                    try:
                        page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=45000)
                    except Exception:
                        pass
                sleep_s(3)
                # 已登录访问 /auth/login 会跳到首页等页面：直接跳控制台确认，确认登录态即可
                if "/auth/login" not in page.url:
                    log(f"访问登录页被重定向到 {page.url}，检查控制台确认登录态")
                    try:
                        page.goto(server_url, wait_until="domcontentloaded", timeout=45000)
                    except Exception:
                        pass
                    sleep_s(4)
                    has_ui = page.evaluate("() => !!document.querySelector('[class*=\"console-btn\"], [class*=\"serverTrigger\"]')")
                    if ("/auth/login" not in page.url) and (has_ui or get_status(page) in ("online", "offline", "starting")):
                        log("已有有效会话，跳过表单登录")
                        logged_in = True
                        save_cookies(context, sid)
                        break
                if logged_in:
                    break
                page.wait_for_selector('input[name="email"], input[type="email"], input#email', timeout=30000)
                sleep_s(1)
                shot(page, "01_login" if attempt == 0 else "01_login_retry")
                email_ok = fill_react_input(page, 'input[name="email"], input#email, input[name="email-address"], input[type="email"]', email, "email")
                pass_ok = fill_react_input(page, 'input[name="password"], input#password, input[type="password"]', password, "password")
                shot(page, "02_creds")
                if not email_ok or not pass_ok:
                    raise RuntimeError(f"登录表单填写失败: email={email_ok} password={pass_ok}")

                t_ok = solve_turnstile(page, 65)
                log(f"login turnstile {'ok' if t_ok else 'unconfirmed'}" + ("" if attempt == 0 else " (retry)"))
                shot(page, "03_turnstile" if attempt == 0 else "03_turnstile_retry")
                if not t_ok and attempt == 0:
                    log("登录验证码未过，刷新重试一次")
                    continue

                lp = click_btn(page, [r"^sign in$", r"^登录$"])
                if not lp:
                    page.keyboard.press("Enter")
                log(f"提交登录 ({lp})")

                session_ok = False
                for probe in range(5):
                    # 每段等 25s 看 URL 是否离开登录页
                    seg_end = time.time() + 25
                    while time.time() < seg_end:
                        if "/auth/login" not in page.url:
                            break
                        sleep_s(1)
                    if "/auth/login" not in page.url:
                        session_ok = True
                        break
                    # URL 未变也可能是 cookie 已写入但前端未跳转，直接探一次控制台确认会话
                    log(f"登录提交后第 {probe + 1} 次探测会话...")
                    try:
                        page.goto(server_url, wait_until="domcontentloaded", timeout=30000)
                    except Exception:
                        pass
                    sleep_s(3)
                    has_ui = page.evaluate("() => !!document.querySelector('[class*=\"console-btn\"], [class*=\"serverTrigger\"]')")
                    if ("/auth/login" not in page.url) and (has_ui or get_status(page) in ("online", "offline", "starting")):
                        session_ok = True
                        log("控制台会话确认有效")
                        break
                    if attempt == 0 and probe >= 1:
                        # 确实没登录上，回到登录页走下一次重试
                        break
                    try:
                        page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=30000)
                    except Exception:
                        pass
                    sleep_s(2)

                left_login = session_ok
                shot(page, "04_after_login")
                log(f"session_ok={session_ok} url={page.url}")
                if session_ok:
                    break
                if attempt == 1:
                    err = page.evaluate("""() => {
                        const els = [...document.querySelectorAll('[role="alert"],.alert,[class*="error"]')];
                        return els.map(e => (e.textContent||'').trim()).filter(Boolean).join('|').slice(0, 200);
                    }""")
                    raise RuntimeError("login failed: " + (err or "session not established"))

            if "/auth/2fa" in page.url:
                raise RuntimeError("账号启用了 2FA，请关闭 2FA 或改用 cookie")
            if ("/auth/login" in page.url) and not logged_in:
                raise RuntimeError("login failed: still on /auth/login")
            log("login ok")
            save_cookies(context, sid)
            Path("fresh-login.flag").write_text(str(int(time.time())), encoding="utf-8")

        try:
            page.goto(server_url, wait_until="domcontentloaded", timeout=45000)
        except Exception:
            pass
        sleep_s(3)
        shot(page, "05_console")
        st = get_status(page)
        log(f"status: {st}")

        label = html.escape(str(acc.get("label") or tag).replace("<", "").replace(">", "").replace("&", ""))
        if st in ("starting", "online"):
            tg(f"✅ <b>Falix</b> [{idx}/{total}] 状态 <code>{st}</code>，无需操作")
            log("already running")
        else:
            final = do_start(page, last_power)
            if final in ("starting", "online"):
                tg(f"✅ <b>Falix</b> [{idx}/{total}] 启动成功，状态: <code>{final}</code>")
                log("start success")
            elif final == "blocked":
                msg = last_power["error"] or "HTTP 402"
                log("start blocked: " + msg)
                log("::warning::Falix 启动被拒: " + msg)
                tg(f"⚠️ <b>Falix</b> [{idx}/{total}] 启动被拒: {html.escape(msg)}")
            else:
                tg(f"⚠️ <b>Falix</b> [{idx}/{total}] 启动后仍为 <code>{html.escape(final)}</code>")
                log("::warning::Falix 启动失败: " + final)

        try:
            page.goto(timer_url, wait_until="domcontentloaded", timeout=45000)
        except Exception:
            pass
        sleep_s(3)
        time_before = read_time(page)
        log(f"time before extend: {time_before}s")

        ext = do_extend(page, read_time)
        if ext == "login":
            raise RuntimeError("timer page redirected to login")

        try:
            page.goto(timer_url, wait_until="domcontentloaded", timeout=45000)
        except Exception:
            pass
        sleep_s(3)
        time_after = read_time(page)
        log(f"time after extend: {time_after}s (ext={ext})")

        def fmt(s):
            return f"{s // 3600}h{(s % 3600) // 60}m"

        if time_after > time_before > 0 and time_after > 0:
            gain = time_after - time_before
            tg(f"✅ <b>Falix</b> [{idx}/{total}] 计时器已续期: {fmt(time_before)} → {fmt(time_after)} +{gain}s")
            log(f"timer extend success (verified gain={gain})")
        elif ext == "capped" or time_after >= CAP_SECONDS - 3600:
            tg(f"✅ <b>Falix</b> [{idx}/{total}] 计时器接近上限: {fmt(time_after)}，无需续期")
            log(f"timer already near cap ({time_after}s)")
        elif time_after > 0 and time_before == -1:
            tg(f"✅ <b>Falix</b> [{idx}/{total}] 计时器读数: {fmt(time_after)}（续期状态: {html.escape(ext)}）")
            log("timer extend result (timeBefore unknown)")
        elif ext == "ok":
            tg(f"✅ <b>Falix</b> [{idx}/{total}] 计时器已续期（时间校验: {time_before}→{time_after}）")
            log("timer extend success (unverified)")
        else:
            tg(f"⚠️ <b>Falix</b> [{idx}/{total}] 计时器续期失败: <code>{html.escape(ext)}</code>（{time_before}→{time_after}）")
            raise RuntimeError(f"timer extend failed: {ext} ({time_before}s->{time_after}s)")

        # 登录态复用成功也刷新 cookie 时间
        save_cookies(context, sid)
    finally:
        try:
            page.close()
        except Exception:
            pass


def main():
    accounts = get_accounts()
    if not accounts:
        log("未配置任何账号（检查 FALIX_ACCOUNTS / FALIX_* secrets）")
        return 1

    failed = 0
    with Camoufox(headless=False, humanize=True, geoip=True, locale="en-US", i_know_what_im_doing=True) as browser:
        for i, acc in enumerate(accounts):
            label = re.sub(r"[<>&]", "", str(acc.get("label") or f"acct-{i + 1}"))
            tag = f"[{i + 1}/{len(accounts)}] {label}"
            global CURRENT_TAG
            CURRENT_TAG = tag
            page = None
            try:
                page = browser.new_page()
                run_account(page, acc, i + 1, len(accounts), tag)
            except Exception as e:
                failed += 1
                msg = str(e)
                log(f"{tag} 失败: {msg}")
                tg(f"❌ <b>Falix</b> [{i + 1}/{len(accounts)}] 失败: {html.escape(msg[:200])}")
                if page:
                    try:
                        page.screenshot(path=str(SHOT_DIR / f"a{i + 1}_error.png"), timeout=10000)
                    except Exception:
                        pass
                if "closed" in msg.lower() and "browser" in msg.lower():
                    return 2
            finally:
                if page:
                    try:
                        page.close()
                    except Exception:
                        pass
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
