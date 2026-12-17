#!/usr/bin/env node
/*
  打开/复用一个独立的 Chrome for Testing profile，用于 DeepSeek Web 登录，
  并把最少的 auth 元数据提取到 deepseek-auth.json。

  用法：
    node scripts/deepseek_chrome_auth.js
    # 可选覆盖：CHROME_PATH="/path/to/browser" node scripts/deepseek_chrome_auth.js
    # 可选复用：DEEPSEEK_REUSE_CHROME=1 DEEPSEEK_KEEP_CHROME_PROFILE=1 node scripts/deepseek_chrome_auth.js

  默认 auth 会启动一个干净的一次性 Chrome for Testing profile，并使用
  --use-mock-keychain 避免 macOS 钥匙串弹窗。

  流程：
    1. 在打开的 Chrome profile 中登录 chat.deepseek.com。
    2. 发送一条简短消息（例如：ok），让前端初始化状态。
    3. 回到终端按 Enter。
*/
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { loadDotEnv } = require('../lib/env');
const { defaultAuthOutputPath, secureWriteJson } = require('./auth_import');

const repoRoot = path.resolve(__dirname, '..');
loadDotEnv(path.join(repoRoot, '.env'));
const qwenRepoRoot = path.resolve(repoRoot, '..', 'FreeQwenApi');
const profileDir =
    process.env.DEEPSEEK_CHROME_PROFILE ||
    path.join(repoRoot, '.chrome-for-testing-profile-deepseek');
// 使用专用默认端口，避免复用 9333 上旧的普通 Chrome auth 窗口。
const port = Number(process.env.DEEPSEEK_CHROME_PORT || 9334);
const outPath = defaultAuthOutputPath(process.env, repoRoot);
const url = 'https://chat.deepseek.com/';
const reuseChrome = /^(1|true|yes|on)$/i.test(
    process.env.DEEPSEEK_REUSE_CHROME || '',
);
const keepProfile = /^(1|true|yes|on)$/i.test(
    process.env.DEEPSEEK_KEEP_CHROME_PROFILE || '',
);

function shellPatternSafe(s) {
    return String(s).replace(/[\\"']/g, '.');
}

function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {}
}

function killExistingTestingChrome() {
    // 上一次 auth 运行会留下一个分离的 Chrome 进程。删除其 profile 并
    // 复用 DevTools 端口之前，必须先让它退出。
    if (process.platform === 'win32') return;
    const patterns = [`--remote-debugging-port=${port}`, profileDir].map(
        shellPatternSafe,
    );
    for (const pattern of patterns) {
        try {
            // `--`：端口模式以短横线开头，不是选项。
            execFileSync('pkill', ['-f', '--', pattern], {
                stdio: 'ignore',
            });
        } catch {}
    }
    sleepSync(800);
}

// 跨平台：请仍在监听我们 DevTools 端口的 Chrome 退出。
async function closeChromeViaDevtools() {
    if (typeof WebSocket === 'undefined') return false;
    const version = await devtoolsReady();
    if (!version?.webSocketDebuggerUrl) return false;
    try {
        const browser = new CDP(version.webSocketDebuggerUrl);
        await Promise.race([browser.ready(), sleep(2000)]);
        await Promise.race([browser.send('Browser.close'), sleep(2000)]);
        browser.close();
    } catch {}
    for (let i = 0; i < 20 && (await devtoolsReady()); i++) await sleep(250);
    return true;
}

function removeProfileSafely(dir) {
    if (!fs.existsSync(dir)) return;
    for (let i = 0; i < 5; i++) {
        try {
            fs.rmSync(dir, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 250,
            });
            if (!fs.existsSync(dir)) return;
        } catch (e) {
            if (i === 4) {
                const staleDir = `${dir}.stale-${Date.now()}`;
                try {
                    fs.renameSync(dir, staleDir);
                } catch (renameError) {
                    throw new Error(
                        `Chrome profile ${dir} 仍在使用中（${renameError.code || renameError.message}）。请关闭 DeepSeek auth 的 Chrome 窗口后重试。`,
                    );
                }
                try {
                    fs.rmSync(staleDir, {
                        recursive: true,
                        force: true,
                        maxRetries: 3,
                        retryDelay: 250,
                    });
                } catch {}
                console.log(
                    `[auth] 旧 profile 被占用；已移开：${staleDir}`,
                );
                return;
            }
        }
        sleepSync(300);
    }
}

function resolveChromePath() {
    if (process.env.CHROME_PATH) return process.env.CHROME_PATH;

    // 优先使用 Puppeteer 自带的 "Google Chrome for Testing"（如果可用）。
    for (const base of [repoRoot, qwenRepoRoot]) {
        try {
            const puppeteerPath = require.resolve('puppeteer', {
                paths: [base],
            });
            const puppeteer = require(puppeteerPath);
            if (typeof puppeteer.executablePath === 'function') {
                const p = puppeteer.executablePath();
                if (p && fs.existsSync(p)) return p;
            }
        } catch {}
    }

    // 在常见的 Puppeteer 缓存位置查找 Chrome for Testing。
    //（旧版本只支持 macOS，在 Windows 上会坏。）
    const home = process.env.HOME || process.env.USERPROFILE || '';
    if (home) {
        const cacheRoot = path.join(home, '.cache', 'puppeteer', 'chrome');
        try {
            // macOS / Linux 风格的缓存布局。
            const candidates = fs
                .readdirSync(cacheRoot)
                .flatMap((dir) => {
                    const baseDir = path.join(cacheRoot, dir);
                    if (process.platform === 'darwin') {
                        return [
                            path.join(
                                baseDir,
                                'chrome-mac-arm64',
                                'Google Chrome for Testing.app',
                                'Contents',
                                'MacOS',
                                'Google Chrome for Testing',
                            ),
                            path.join(
                                baseDir,
                                'chrome-mac-x64',
                                'Google Chrome for Testing.app',
                                'Contents',
                                'MacOS',
                                'Google Chrome for Testing',
                            ),
                        ];
                    }
                    if (process.platform === 'win32') {
                        // Windows 上 Puppeteer 缓存布局不总是相同；尝试最常见的一种。
                        // 还要考虑可执行文件可能是 chrome.exe 或 chrome-win64\chrome.exe。
                        return [
                            path.join(baseDir, 'chrome-win64', 'chrome.exe'),
                            path.join(baseDir, 'chrome-win64', 'chrome.exe'),
                        ];
                    }
                    // linux
                    return [
                        path.join(baseDir, 'chrome-linux64', 'chrome'),
                        path.join(baseDir, 'chrome-linux64', 'chrome.exe'),
                    ];
                })
                .filter((p) => p && fs.existsSync(p))
                .sort()
                .reverse();
            if (candidates[0]) return candidates[0];
        } catch {}
    }

    // 最后手段：操作系统默认的 Chrome 位置。
    // 操作系统默认 Chrome 位置（保持灵活简短）。
    if (process.platform === 'win32') {
        const candidates = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        ];
        for (const c of candidates) {
            if (fs.existsSync(c)) return c;
        }
    } else if (process.platform === 'darwin') {
        const candidates = [
            '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ];
        for (const c of candidates) {
            if (fs.existsSync(c)) return c;
        }
    }

    // 最终兜底：尝试旧版 macOS Chrome 路径以保持向后兼容
    //（在 Windows 上无害，因为上面的 fs.existsSync 会失败）。
    const legacyMac =
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    if (fs.existsSync(legacyMac)) return legacyMac;

    return ''; // 由调用方给出更友好的错误信息。
}

const chromePath = resolveChromePath();

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function ask(q) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    return new Promise((resolve) =>
        rl.question(q, (ans) => {
            rl.close();
            resolve(ans);
        }),
    );
}
async function fetchJson(u, opts) {
    const r = await fetch(u, opts);
    if (!r.ok) throw new Error(`${u} -> HTTP ${r.status}`);
    return await r.json();
}
async function devtoolsReady() {
    try {
        return await fetchJson(`http://127.0.0.1:${port}/json/version`);
    } catch {
        return null;
    }
}
async function waitDevtools() {
    for (let i = 0; i < 80; i++) {
        const v = await devtoolsReady();
        if (v) return v;
        await sleep(250);
    }
    throw new Error('Chrome DevTools 端点未能启动');
}
async function getPageTarget() {
    for (let i = 0; i < 40; i++) {
        const targets = await fetchJson(`http://127.0.0.1:${port}/json`);
        const page =
            targets.find(
                (t) => t.type === 'page' && /chat\.deepseek\.com/.test(t.url),
            ) || targets.find((t) => t.type === 'page');
        if (page?.webSocketDebuggerUrl) return page;
        await sleep(250);
    }
    throw new Error('未找到 Chrome 页面目标');
}
class CDP {
    constructor(wsUrl) {
        if (typeof WebSocket === 'undefined') {
            throw new Error(
                `npm run auth 需要 Node.js 22+（内置 WebSocket）；当前是 Node ${process.versions.node}。请升级 Node 或使用 npm run auth:import。`,
            );
        }
        this.ws = new WebSocket(wsUrl);
        this.id = 0;
        this.pending = new Map();
        this.events = [];
        this.ws.onmessage = (ev) => {
            const msg = JSON.parse(ev.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                msg.error
                    ? reject(new Error(JSON.stringify(msg.error)))
                    : resolve(msg.result);
            } else if (msg.method) {
                this.events.push(msg);
                if (this.events.length > 1000) this.events.shift();
            }
        };
    }
    ready() {
        return new Promise((resolve, reject) => {
            this.ws.onopen = resolve;
            this.ws.onerror = reject;
        });
    }
    send(method, params = {}) {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) =>
            this.pending.set(id, { resolve, reject }),
        );
    }
    close() {
        try {
            this.ws.close();
        } catch {}
    }
}
function parseMaybeJson(s) {
    if (!s) return null;
    try {
        return JSON.parse(s);
    } catch {
        return null;
    }
}
function normalizeToken(raw) {
    if (!raw) return '';
    const parsed = parseMaybeJson(raw);
    if (parsed && typeof parsed === 'object')
        return (
            parsed.value ||
            parsed.token ||
            parsed.access_token ||
            parsed.accessToken ||
            ''
        );
    return String(raw).trim();
}
async function readPageAuth(cdp) {
    const evalRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
      const out = {href: location.href, localStorage:{}, sessionStorage:{}, resources: [],
        profile: {
          userAgent: navigator.userAgent || '',
          language: navigator.language || '',
          languages: Array.from(navigator.languages || []),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
          // UTC 以东的秒数（例如 Asia/Shanghai -> 28800），与网页客户端
          // 发送的 x-client-timezone-offset 请求头一致。
          timezoneOffset: -new Date().getTimezoneOffset() * 60,
        }};
      for (let i=0;i<localStorage.length;i++){ const k=localStorage.key(i); out.localStorage[k]=localStorage.getItem(k); }
      for (let i=0;i<sessionStorage.length;i++){ const k=sessionStorage.key(i); out.sessionStorage[k]=sessionStorage.getItem(k); }
      out.resources = performance.getEntriesByType('resource').map(r => r.name).filter(n => /wasm|chat\\/completion|pow|chat_session/.test(n)).slice(-100);
      return out;
    })()`,
        returnByValue: true,
    });
    const pageState = evalRes.result.value || {};
    const stores = [
        pageState.localStorage || {},
        pageState.sessionStorage || {},
    ];
    let token = '';
    for (const store of stores) {
        for (const key of [
            'userToken',
            'token',
            'auth_token',
            'access_token',
            'accessToken',
        ]) {
            token = normalizeToken(store[key]);
            if (token) break;
        }
        if (token) break;
    }
    if (!token) {
        for (const store of stores) {
            for (const [k, v] of Object.entries(store)) {
                if (/token/i.test(k)) {
                    token = normalizeToken(v);
                    if (token) break;
                }
            }
            if (token) break;
        }
    }

    const cookieRes = await cdp.send('Network.getAllCookies');
    const cookies = (cookieRes.cookies || []).filter((c) =>
        /deepseek\.com$/.test(c.domain),
    );
    const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    let hif_dliq = '',
        hif_leim = '';
    // 真实浏览器画像请求头，从页面自身的请求中捕获，
    // 使代理可以复用它们，而不是用写死的值。
    const profileHeaders = {};
    const PROFILE_HEADER_KEYS = {
        'user-agent': 'userAgent',
        'accept-language': 'acceptLanguage',
        'sec-ch-ua': 'secChUa',
        'sec-ch-ua-mobile': 'secChUaMobile',
        'sec-ch-ua-platform': 'secChUaPlatform',
        'x-client-version': 'clientVersion',
        'x-app-version': 'appVersion',
        'x-client-locale': 'clientLocale',
        'x-client-timezone-offset': 'clientTimezoneOffset',
    };
    for (const ev of cdp.events) {
        const headers = ev.params?.headers || ev.params?.request?.headers;
        if (!headers) continue;
        const reqUrl = ev.params?.request?.url || '';
        const fromDeepSeek = !reqUrl || /deepseek\.com/.test(reqUrl);
        for (const [k, v] of Object.entries(headers)) {
            const lk = k.toLowerCase();
            if (lk === 'x-hif-dliq') hif_dliq = String(v);
            if (lk === 'x-hif-leim') hif_leim = String(v);
            if (fromDeepSeek && PROFILE_HEADER_KEYS[lk] && v) {
                profileHeaders[PROFILE_HEADER_KEYS[lk]] = String(v);
            }
            if (
                lk === 'authorization' &&
                !token &&
                /^Bearer\s+/i.test(String(v))
            )
                token = String(v).replace(/^Bearer\s+/i, '');
        }
    }

    const wasmUrl =
        (pageState.resources || []).find((u) => /sha3.*\.wasm/.test(u)) ||
        'https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm';
    // 先用页面报告的值，再用页面自身的请求头覆盖
    //（这是对该浏览器实际发送内容最忠实的复制）。
    const profile = { ...(pageState.profile || {}), ...profileHeaders };
    return {
        token,
        cookie,
        hif_dliq,
        hif_leim,
        profile,
        wasmUrl,
        baseUrl: 'https://chat.deepseek.com',
        href: pageState.href,
        cookiesCount: cookies.length,
    };
}
function chromeInstallHelp(missingPath) {
    return `未找到 Chrome/Chrome for Testing${missingPath ? `：${missingPath}` : ''}。

如何修复：
  Windows PowerShell:
    $env:CHROME_PATH="C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"; npm run auth
    # 或正常安装 Chrome：https://www.google.com/chrome/

  macOS:
    CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm run auth
    # 或安装 Chrome for Testing / Google Chrome。

  Linux / Chromium:
    CHROME_PATH=$(which chromium) npm run auth
    # Ubuntu 示例：sudo apt install chromium-browser || sudo apt install chromium

如果 Chrome 安装在其他位置，请把 CHROME_PATH 设为真实的可执行文件路径。`;
}

async function main() {
    if (!fs.existsSync(chromePath))
        throw new Error(chromeInstallHelp(chromePath));
    if (typeof WebSocket === 'undefined') {
        throw new Error(
            `npm run auth 需要 Node.js 22+（内置 WebSocket）；当前是 Node ${process.versions.node}。请升级 Node 或使用 npm run auth:import。`,
        );
    }

    if (!reuseChrome) {
        await closeChromeViaDevtools();
        killExistingTestingChrome();
        if (!keepProfile && fs.existsSync(profileDir)) {
            removeProfileSafely(profileDir);
            console.log(
                `[auth] 已删除旧的 Chrome for Testing profile：${profileDir}`,
            );
        }
    }
    fs.mkdirSync(profileDir, { recursive: true });

    if (reuseChrome && (await devtoolsReady())) {
        console.log(`[auth] 复用端口 ${port} 上的 Chrome DevTools`);
    } else {
        console.log(
            `[auth] 启动干净的 Chrome for Testing profile：${profileDir}`,
        );
        console.log(`[auth] 浏览器可执行文件：${chromePath}`);
        const chrome = spawn(
            chromePath,
            [
                `--user-data-dir=${profileDir}`,
                `--remote-debugging-port=${port}`,
                '--use-mock-keychain',
                '--password-store=basic',
                '--disable-sync',
                '--disable-extensions',
                '--disable-component-extensions-with-background-pages',
                '--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,Translate',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-infobars',
                url,
            ],
            { stdio: 'ignore', detached: true },
        );
        chrome.unref();
    }

    await waitDevtools();
    const target = await getPageTarget();
    const cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    console.log(
        '\n[auth] Chrome 已打开。请在这个独立窗口中登录 DeepSeek。',
    );
    console.log(
        '[auth] 登录后在 DeepSeek 发送一条简短消息，例如：ok',
    );
    await ask(
        '[auth] 登录并发送测试消息后——在这里按 ENTER：',
    );

    let auth = null;
    for (let i = 0; i < 20; i++) {
        auth = await readPageAuth(cdp);
        if (auth.token && auth.cookie) break;
        await sleep(500);
    }
    const { href, cookiesCount, ...persisted } = auth;
    const complete = Boolean(persisted.token && persisted.cookie);
    if (complete) {
        // 凭证：仅所有者可读写的权限（npm run doctor 会检查这一点）。
        secureWriteJson(outPath, persisted);
        console.log(`[auth] 已保存：${outPath}`);
    } else {
        // 绝不用不完整的登录覆盖可用的 auth 文件。
        console.log(`[auth] 未保存：登录不完整，${outPath} 保持不变。`);
    }
    console.log(`[auth] 页面：${href || '未知'}`);
    console.log(
        `[auth] token：${persisted.token ? 'OK（' + persisted.token.length + ' 个字符）' : '缺失'}`,
    );
    console.log(
        `[auth] cookie：${persisted.cookie ? 'OK（' + cookiesCount + ' 个 cookie）' : '缺失'}`,
    );
    console.log(
        `[auth] hif 请求头：${persisted.hif_dliq || persisted.hif_leim ? '已捕获' : '未捕获/可选'}`,
    );
    cdp.close();
    if (!complete) process.exitCode = 2;
}
main().catch((e) => {
    console.error('[auth] 错误：', e);
    process.exit(1);
});
