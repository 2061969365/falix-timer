# Falix Timer 自动续期

针对 `https://client.falixnodes.net/timer?id=<SERVER_ID>` 的 GitHub Actions 自动续期脚本。

## 当前实现（2026-12 Camoufox 版）

- **验证码方案：Camoufox（Firefox 内核指纹浏览器）+ Playwright Python + WARP**
  - 为什么不用 Chrome：Falix 的 Cloudflare Turnstile 在 GitHub Actions 上会对 Chrome（无论是普通 `puppeteer-core`、stealth、`puppeteer-real-browser` 还是 CDP/xdotool 真实鼠标点击）因环境指纹（Xvfb 下无真实 GPU，WebGL 只有 SwiftShader）而拒绝发放 token。
  - Camoufox 在底层改写浏览器指纹，实测可在 GitHub Actions + WARP 环境下稳定拿到 Turnstile token，完成登录和 `/timer/extend`。
- **多账号**：`FALIX_ACCOUNTS`（JSON 数组）与单账号 secrets（`FALIX_EMAIL` / `FALIX_PASSWORD` / `FALIX_SERVER_ID`）按 `serverId` 去重合并，JSON 优先。每个账号使用独立的浏览器 context，互不影响；单个账号失败不影响其余账号，最后汇总退出码。
- **Cookie 缓存**：每个账号的 cookie 按 `serverId` 保存在 `cookies.json`，通过 `actions/cache` 跨运行复用。只有确认进入控制台（而非登录表单）才视为 cookie 有效，否则自动重新登录。
- **登录流程**：等输入框渲染后用原生 setter 写入 email/password → 处理 Turnstile → 点 `Sign in` → 若 URL 未及时跳转，主动访问控制台确认会话是否已建立。
- **服务器保活**：访问 `/server/<ID>/console`，读取服务器状态（优先 `serverTrigger`）。离线时点击 `Start`，处理 `Watch ad` 弹窗并轮询状态，最多 3 轮。若 `/console/power` 返回 402（如免费服务器被限制），输出 `::warning::` 并继续执行计时器续期。
- **计时器续期**：在 timer 页处理 Turnstile 后点击 `Add time` 调用 `/timer/extend`。判定依据以计时器读数增加为准（解析兼容英文 `167 hours ...` 与中文 `167 小时 ...`，并用 `/timer` API 返回到期时间戳兜底）。达到 168h 上限（剩余 ≥167h）直接判 `capped` 成功，不再空点。续期失败会抛出异常使 run 变红。
- **定时**：每天 `02:17 UTC`（北京时间 `10:17`）运行；也可在 Actions 手动触发，勾选 `force_login` 可忽略缓存 cookie 强制测试登录流程。

## Secrets 配置

| Secret | 必填 | 说明 |
|---|---|---|
| `FALIX_EMAIL` | 单账号必填 | 主号邮箱 |
| `FALIX_PASSWORD` | 单账号必填 | 主号密码 |
| `FALIX_SERVER_ID` | 单账号必填 | 主号服务器 ID |
| `FALIX_ACCOUNTS` | 多账号 | JSON 数组，例如 `[{"email":"a@x.com","password":"...","serverId":"3590567","label":"小号"}]`，与单账号 secrets 合并去重 |
| `TG_TOKEN` | 可选 | Telegram Bot Token |
| `TG_CHAT_ID` | 可选 | Telegram Chat ID |

## 工作流结构

- `run.py`：仓库根目录下的独立 Python 脚本，CI 直接运行，方便本地调试与阅读。
- `.github/workflows/falix-auto-start.yml`：安装 Python 与 Camoufox（二进制缓存到 `actions/cache`，下载时带 `GITHUB_TOKEN` 避免 API 限流）→ 启用 WARP → 恢复 `cookies.json` → `xvfb-run` 下运行 `run.py` → 上传 `/tmp/ss` 截图 artifact（保留 3 天）并保存 cookie → 清理旧 run（只保留最近 3 次）。
- `Keepalive.yml`：定期提交 `.github/keep-alive.txt` 防止仓库 60 天无活动休眠。
