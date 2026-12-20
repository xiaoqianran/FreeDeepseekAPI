#!/usr/bin/env node
/**
 * 包装 DeepSeek Web API 的 OpenAI 兼容 API 服务器
 * 同时支持流式（SSE）和非流式模式
 * 包含工具调用：将工具定义注入系统提示词，
 * 解析 LLM 文本响应中的 TOOL_CALL 模式，并返回 OpenAI 的 tool_calls 格式。
 * 
 * 按智能体划分会话：每个唯一的 `user` 字段都有其专属的 DeepSeek Web 会话。
 * 自动重置：消息链达到 100 条或存在超过 2 小时时，会话将重置。
 * 默认监听 127.0.0.1:9655（HOST 可配置）
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const crypto = require('crypto');
const events = require('events');
const { spawnSync } = require('child_process');
const { solvePOW } = require('./lib/pow');
const { loadDotEnv } = require('./lib/env');

// 后端选择：wuxigpt（默认，通过浏览器插件桥接已登录的对话页）
// 或 deepseek（直连 DeepSeek Web API）。设 BACKEND=deepseek 即切换。
// 先加载 .env；loadDotEnv 自身保证真实环境变量优先。
if (require.main === module) loadDotEnv(path.join(__dirname, '.env'));
const BACKEND = String(process.env.BACKEND || '').toLowerCase().trim() || 'wuxigpt';
const IS_WUXIGPT = BACKEND === 'wuxigpt';

function envNumber(name, fallback, min = 0) {
    const raw = process.env[name];
    const value = raw === undefined || String(raw).trim() === '' ? NaN : Number(raw);
    return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

// DeepSeek Web 端点。可覆盖，以支持企业镜像和离线测试。
const DS_BASE_URL = String(process.env.DEEPSEEK_BASE_URL || 'https://chat.deepseek.com').replace(/\/+$/, '');
function dsUrl(pathname) { return `${DS_BASE_URL}${pathname}`; }

// 每次 DeepSeek 请求的网络超时。普通 fetch() 没有默认超时，因此
// 上游卡住会使入站请求无限期挂起（并一直占用账号）。
const DS_FETCH_TIMEOUT_MS = envNumber('DEEPSEEK_FETCH_TIMEOUT_MS', 60000, 1000);
// 补全是长连接的 SSE 流：思考型回答通常需要超过
// 一分钟，因此该流按不活跃时长而非总时长设限。
const DS_STREAM_IDLE_TIMEOUT_MS = envNumber('DEEPSEEK_STREAM_IDLE_TIMEOUT_MS', DS_FETCH_TIMEOUT_MS, 1000);
const DS_STREAM_MAX_MS = envNumber('DEEPSEEK_STREAM_MAX_MS', 10 * 60 * 1000, 1000);
// 流式请求尚无内容可发送时（工具回合被缓冲，
// 或 DeepSeek 启动缓慢），在静默达到此时长后写入一条 SSE 注释，
// 以免客户端和代理断开空闲连接。
const STREAM_KEEPALIVE_MS = envNumber('DEEPSEEK_STREAM_KEEPALIVE_MS', 10000, 1000);
function timeoutError(message) {
    const error = new Error(message);
    error.name = 'TimeoutError';
    return error;
}

// 使 `controller` 跟随外部信号（入站请求被
// 取消时）。适用于缺少 AbortSignal.any 的 Node 18。
function followSignal(controller, signal) {
    if (!signal) return;
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw signal.reason || new Error('请求已中止');
}

// 短 JSON 请求（PoW、创建会话）：受 DS_FETCH_TIMEOUT_MS 限制，
// 包括响应体，并与入站请求一同取消。
function dsFetch(url, options = {}, timeoutMs = DS_FETCH_TIMEOUT_MS) {
    const controller = new AbortController();
    followSignal(controller, options.signal);
    followSignal(controller, AbortSignal.timeout(timeoutMs));
    return fetch(url, { ...options, signal: controller.signal });
}

// 启动流式补全请求。返回的控制器让 SSE
// 读取器可以强制执行空闲超时；options.signal（入站请求）会在
// 客户端断开连接时取消上游生成。
async function dsFetchStream(url, options = {}) {
    const controller = new AbortController();
    followSignal(controller, options.signal);
    const connectTimer = setTimeout(() => controller.abort(timeoutError(`DeepSeek 未在 ${DS_FETCH_TIMEOUT_MS}ms 内响应`)), DS_FETCH_TIMEOUT_MS);
    try {
        const resp = await fetch(url, { ...options, signal: controller.signal });
        resp.abortController = controller;
        return resp;
    } finally {
        clearTimeout(connectTimer);
    }
}

// 读取（非流式）错误响应体时不信任上游能将其完整发送：
// 卡住的响应体不得无限期占用请求、其会话锁和
// 并发槽位。
async function readUpstreamText(resp, timeoutMs = DS_FETCH_TIMEOUT_MS) {
    const timer = setTimeout(() => resp.abortController?.abort(timeoutError(`DeepSeek 错误响应体未在 ${timeoutMs}ms 内收到`)), timeoutMs);
    try {
        return await resp.text();
    } catch (error) {
        return '';
    } finally {
        clearTimeout(timer);
    }
}

// 迭代响应体；若 DS_STREAM_IDLE_TIMEOUT_MS 内无
// 数据或总时长超过 DS_STREAM_MAX_MS，则中止它。
async function* readStreamWithTimeouts(resp) {
    const controller = resp.abortController;
    const body = resp.body;
    if (!body) return;
    if (!controller) { yield* body; return; }
    let idleTimer = null;
    const armIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => controller.abort(timeoutError(`DeepSeek 流已空闲 ${DS_STREAM_IDLE_TIMEOUT_MS}ms`)), DS_STREAM_IDLE_TIMEOUT_MS);
    };
    const maxTimer = setTimeout(() => controller.abort(timeoutError(`DeepSeek 流时长超过 ${DS_STREAM_MAX_MS}ms`)), DS_STREAM_MAX_MS);
    armIdle();
    try {
        for await (const chunk of body) {
            armIdle();
            yield chunk;
        }
    } catch (error) {
        throw controller.signal.aborted && controller.signal.reason ? controller.signal.reason : error;
    } finally {
        clearTimeout(idleTimer);
        clearTimeout(maxTimer);
    }
}

const SERVER_HOST = os.hostname();  // 动态检测主机名
const SERVER_PUBLIC_IP = (() => {
    try {
        const interfaces = os.networkInterfaces();
        for (const name of Object.keys(interfaces)) {
            for (const iface of interfaces[name]) {
                if (iface.family === 'IPv4' && !iface.internal) return iface.address;
            }
        }
    } catch (e) {}
    return 'localhost';
})();

const FORGETMEAI_WATERMARK = 't.me/forgetmeai';
const PORT = Number(process.env.PORT || 9655);
const HOST = process.env.HOST || '127.0.0.1';

function loadProxyApiKey(env = process.env) {
    if (env.PROXY_API_KEY) return String(env.PROXY_API_KEY);
    const secretPath = String(env.PROXY_API_KEY_FILE || '').trim();
    if (!secretPath) return '';
    try {
        return fs.readFileSync(secretPath, 'utf8').trim();
    } catch (error) {
        // 缺少可选密钥等同于未设置密钥。容器
        // 部署会设置 REQUIRE_PROXY_API_KEY=1，并在 main() 中失败关闭。
        if (error.code === 'ENOENT') return '';
        throw new Error(`无法读取 PROXY_API_KEY_FILE (${secretPath}): ${error.message}`);
    }
}

function requireProxyApiKey(key, required) {
    if (required && !key) {
        throw new Error('必须设置 PROXY_API_KEY。请设置 PROXY_API_KEY，或挂载密钥并设置 PROXY_API_KEY_FILE。');
    }
}

const PROXY_API_KEY = loadProxyApiKey();
const PROXY_CORS_ORIGINS = new Set(String(process.env.PROXY_CORS_ORIGINS || '')
    .split(',')
    .map(value => normalizeOrigin(value))
    .filter(Boolean));
function formatWatermark(prefix = 'ForgetMeAI') { return `${prefix}: ${FORGETMEAI_WATERMARK}`; }
function printBanner() {
    console.log(`
███████ ██████  ███████ ███████ ██████  ███████ ███████ ███████ ██   ██
██      ██   ██ ██      ██      ██   ██ ██      ██      ██      ██  ██
█████   ██████  █████   █████   ██   ██ █████   █████   █████   █████
██      ██   ██ ██      ██      ██   ██ ██      ██      ██      ██  ██
██      ██   ██ ███████ ███████ ██████  ███████ ███████ ███████ ██   ██

   FreeDeepseekAPI — 后端：${BACKEND}
   ${formatWatermark()}
`);
}
function prompt(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(question, ans => { rl.close(); resolve(ans); }));
}
function isTruthy(value) { return typeof value === 'string' && ['1','true','yes','on'].includes(value.trim().toLowerCase()); }

function isProxyKeyMatch(suppliedKey, expectedKey) {
    if (typeof suppliedKey !== 'string') return false;
    const supplied = Buffer.from(suppliedKey, 'utf8');
    const expected = Buffer.from(String(expectedKey), 'utf8');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

// 接受以 `Authorization: Bearer <key>` 形式提供的代理密钥（OpenAI 客户端、
// Claude Code 的 ANTHROPIC_AUTH_TOKEN），或以 `x-api-key: <key>` 形式提供（Anthropic
// SDK 和 ANTHROPIC_API_KEY）。
function isProxyAuthorized(authorization, expectedKey = PROXY_API_KEY, apiKeyHeader = undefined) {
    if (!expectedKey) return true;
    if (typeof authorization === 'string' && authorization.startsWith('Bearer ')
        && isProxyKeyMatch(authorization.slice('Bearer '.length), expectedKey)) {
        return true;
    }
    return isProxyKeyMatch(apiKeyHeader, expectedKey);
}

function isLoopbackHost(host) {
    const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    return normalized === '127.0.0.1'
        || normalized === '::1'
        || normalized === '::ffff:127.0.0.1'
        || normalized === 'localhost';
}

function normalizeOrigin(origin) {
    const value = String(origin || '').trim().replace(/\/+$/, '');
    if (!value) return '';
    try {
        const parsed = new URL(value);
        return parsed.origin === 'null' ? value : parsed.origin;
    } catch (e) {
        return value;
    }
}

function isBrowserOriginAllowed(origin, allowedOrigins = PROXY_CORS_ORIGINS) {
    if (!origin) return true; // curl、SDK 及其他非浏览器客户端
    const normalized = normalizeOrigin(origin);
    if (allowedOrigins.has(normalized)) return true;
    try {
        const parsed = new URL(normalized);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            && isLoopbackHost(parsed.hostname);
    } catch (e) {
        return false;
    }
}

const CONTEXT_COMPACTED_HEADER = 'X-FreeDeepseek-Context-Compacted';
function setCorsResponseHeaders(res) {
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta, x-agent-session');
    res.setHeader('Access-Control-Expose-Headers', CONTEXT_COMPACTED_HEADER);
}
function markContextCompacted(res) {
    // 实时流可能已经发送了其响应头。
    if (!res.headersSent) res.setHeader(CONTEXT_COMPACTED_HEADER, 'true');
}

// === 按智能体划分的会话存储 ===
const sessions = new Map();  // 以智能体 ID 为键（来自 `user` 字段）
const MAX_HISTORY_LENGTH = 15;
const MAX_HISTORY_CHARS = 10000;
const MAX_HISTORY_ENTRY_CHARS = 2000;  // 每条已存储的助手回答
const MAX_MESSAGE_DEPTH = 100;  // 达到此消息数后自动重置
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;  // 2 小时

// === DeepSeek Web API 配置 — 从外部配置文件加载 ===
const DS_CONFIG_PATH = process.env.DEEPSEEK_AUTH_PATH || path.join(__dirname, 'deepseek-auth.json');
const DEFAULT_ACCOUNT_COOLDOWN_MS = Number(process.env.DEEPSEEK_ACCOUNT_COOLDOWN_MS || 10 * 60 * 1000);
let DS_CONFIG = {};
let dsHeaders = {};
const accounts = [];
let accountRoundRobin = 0;
let inFlight = 0;  // 并发进行中的补全（背压上限）
// 单个入站请求的总体实际耗时预算（限制重试/续写
// 循环）、最大并发补全数，以及空响应重试上限。
const REQUEST_DEADLINE_MS = Number(process.env.DEEPSEEK_REQUEST_DEADLINE_MS || 120000);
const MAX_CONCURRENT = Number(process.env.DEEPSEEK_MAX_CONCURRENT || 24);
const configuredEmptyRetries = Number(process.env.DEEPSEEK_MAX_RETRIES);
const MAX_EMPTY_RETRIES = Number.isFinite(configuredEmptyRetries)
    ? Math.max(0, Math.min(10, Math.floor(configuredEmptyRetries)))
    : 2;
const MIN_UPSTREAM_PROMPT_CHARS = 16000;
const configuredPromptChars = Number(process.env.DEEPSEEK_MAX_PROMPT_CHARS);
const MAX_UPSTREAM_PROMPT_CHARS = Number.isFinite(configuredPromptChars)
    ? Math.max(MIN_UPSTREAM_PROMPT_CHARS, Math.floor(configuredPromptChars))
    : 80000;
// 单个远程 DeepSeek 对话累积全部内容的上限（提示词
// 加回答）。超过后，下一回合将以压缩后的提示词开启新对话：
// 过长的 Web 对话会溢出，并使模型偏离工具
// 协议（#23、#30）。
const MAX_SESSION_CONTEXT_CHARS = Math.max(
    MAX_UPSTREAM_PROMPT_CHARS,
    Math.floor(envNumber('DEEPSEEK_MAX_SESSION_CHARS', MAX_UPSTREAM_PROMPT_CHARS * 3, MIN_UPSTREAM_PROMPT_CHARS)),
);
// DeepSeek 在流内对账号限流时的短暂冷却；
// （"too many messages"）；HTTP 401/403/429 仍使用 DEEPSEEK_ACCOUNT_COOLDOWN_MS。
const RATE_LIMIT_COOLDOWN_MS = envNumber('DEEPSEEK_RATE_LIMIT_COOLDOWN_MS', 60 * 1000, 1000);
const DS_CLIENT_VERSION = process.env.DEEPSEEK_CLIENT_VERSION || '2.0.0';
// 图像理解：DeepSeek Web 会读取通过其文件
// API 上传并由 ref_file_ids 引用的图像。真实的图像上传/状态/引用流程
// 已于 2026-10-07 验证。对于需要阻止上游图像上传的部署，
// 请保留显式的退出选项。
function imageUploadEnabled(env = process.env) {
    const value = env.DEEPSEEK_IMAGE_UPLOAD;
    return value === undefined ? true : isTruthy(String(value));
}
const IMAGE_UPLOAD_ENABLED = imageUploadEnabled();
const MAX_IMAGES_PER_REQUEST = Math.floor(envNumber('DEEPSEEK_MAX_IMAGES', 4, 1));
// 10 MB 的请求体最多可携带约 7.5 MB 经 base64 解码的图像。
const MAX_IMAGE_BYTES = Math.floor(envNumber('DEEPSEEK_MAX_IMAGE_BYTES', 7 * 1024 * 1024, 1024));
const DS_FILE_TIMEOUT_MS = envNumber('DEEPSEEK_FILE_TIMEOUT_MS', 60000, 1000);
const DS_FILE_POLL_MS = envNumber('DEEPSEEK_FILE_POLL_MS', 1000, 50);
const COMPLETION_PATH = '/api/v0/chat/completion';
const FILE_UPLOAD_PATH = '/api/v0/file/upload_file';
function buildBaseHeaders(config = DS_CONFIG) {
    // 登录时捕获的浏览器画像（scripts/deepseek_chrome_auth.js）。
    // 旧版认证文件则回退到之前硬编码的值。
    const profile = (config && typeof config.profile === 'object' && config.profile) || {};
    const pick = (value, fallback) => {
        const text = typeof value === 'number' ? String(value) : value;
        return typeof text === 'string' && text.trim()
            ? text.replace(/[\r\n]/g, '').slice(0, 512)
            : fallback;
    };
    const headers = {
        "User-Agent": pick(profile.userAgent, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"),
        "x-client-platform": "web",
        "x-client-version": pick(profile.clientVersion, DS_CLIENT_VERSION),
        "x-client-locale": pick(profile.clientLocale || profile.language, "ru"),
        "x-client-timezone-offset": pick(profile.clientTimezoneOffset ?? profile.timezoneOffset, "14400"),
        "x-app-version": pick(profile.appVersion || profile.clientVersion, DS_CLIENT_VERSION),
        "Authorization": `Bearer ${config.token || ''}`,
        "x-hif-dliq": config.hif_dliq || '',
        "x-hif-leim": config.hif_leim || '',
        "Origin": "https://chat.deepseek.com",
        "Referer": "https://chat.deepseek.com/",
        "Cookie": config.cookie || '',
        "Content-Type": "application/json",
    };
    // 可选请求头：仅当真实浏览器也发送了它们时才发送。
    const optional = {
        "Accept-Language": profile.acceptLanguage,
        "sec-ch-ua": profile.secChUa,
        "sec-ch-ua-mobile": profile.secChUaMobile,
        "sec-ch-ua-platform": profile.secChUaPlatform,
    };
    for (const [name, value] of Object.entries(optional)) {
        const text = pick(value, '');
        if (text) headers[name] = text;
    }
    return headers;
}
function discoverAuthPaths() {
    if (process.env.DEEPSEEK_AUTH_DIR) {
        try {
            return fs.readdirSync(process.env.DEEPSEEK_AUTH_DIR)
                .filter(f => f.endsWith('.json'))
                .sort()
                .map(f => path.join(process.env.DEEPSEEK_AUTH_DIR, f));
        } catch (e) {
            console.error(`[DS-API] 无法读取 DEEPSEEK_AUTH_DIR： ${e.message}`);
            return [];
        }
    }
    if (process.env.DEEPSEEK_AUTH_PATH && process.env.DEEPSEEK_AUTH_PATH.includes(',')) {
        return process.env.DEEPSEEK_AUTH_PATH.split(',').map(s => s.trim()).filter(Boolean);
    }
    return [DS_CONFIG_PATH];
}
function loadDeepSeekConfig({ fatal = true } = {}) {
    accounts.length = 0;
    const paths = discoverAuthPaths();
    for (const file of paths) {
        try {
            const raw = fs.readFileSync(file, 'utf8');
            const config = JSON.parse(raw);
            const id = `account_${accounts.length + 1}`;
            accounts.push({ id, file, config, headers: buildBaseHeaders(config), cooldownUntil: 0, failures: 0, lastUsedAt: 0 });
        } catch (e) {
            console.error(`[DS-API] 无法加载认证配置 ${file}: ${e.message}`);
        }
    }
    DS_CONFIG = accounts[0]?.config || {};
    dsHeaders = accounts[0]?.headers || buildBaseHeaders({});
    if (accounts.length > 0) {
        console.log(`[DS-API] 已加载 ${accounts.length} 个认证账号： ${accounts.map(a => a.id).join(', ')}`);
        return true;
    }
    if (fatal) {
        console.error(`[DS-API] 致命错误：无法加载任何认证配置。预期路径为 ${paths.join(', ') || DS_CONFIG_PATH}`);
        process.exit(1);
    }
    return false;
}
function hasAuthConfig() { return accounts.some(a => a.config.token && a.config.cookie); }
function accountStatus(account) {
    return {
        id: account.id,
        ready: !!(account.config.token && account.config.cookie),
        cooldown: account.cooldownUntil > Date.now(),
        cooldown_remaining_sec: Math.max(0, Math.ceil((account.cooldownUntil - Date.now()) / 1000)),
        failures: account.failures,
        last_used_at: account.lastUsedAt || null,
    };
}
function selectAccountForSession(session) {
    const now = Date.now();
    if (session.accountId) {
        const sticky = accounts.find(a => a.id === session.accountId);
        if (sticky && sticky.config.token && sticky.config.cookie && sticky.cooldownUntil <= now) return sticky;
    }
    const ready = accounts.filter(a => a.config.token && a.config.cookie && a.cooldownUntil <= now);
    if (ready.length > 0 && session.accountId) {
        // DeepSeek chat_session 属于创建它的认证账号。
        // 如果该账号已消失、凭证已失效或正在冷却，
        // 绝不要在另一个账号下复用其会话 id。当没有
        // 其他可用账号时，将保留该对话，等待其账号恢复。
        resetRemoteSession(session);
        session.accountId = null;
    }
    if (ready.length === 0) {
        const waiting = accounts.filter(a => a.config.token && a.config.cookie).sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
        if (waiting) {
            const waitSec = Math.max(1, Math.ceil((waiting.cooldownUntil - now) / 1000));
            // 加以标记，使请求处理程序返回 429 + Retry-After，而不是
            // 通用 500（集成方的退避依据是状态码，而非文本）。
            const err = new Error(`所有 DeepSeek 认证账号都在冷却中。请在约 ${waitSec} 秒后重试，或使用 npm run auth:import 导入新账号。`);
            err.status = 429; err.retryAfter = waitSec; err.type = 'rate_limit';
            throw err;
        }
        const noAuth = new Error('没有有效的 DeepSeek 认证账号。请运行 npm run auth 或 npm run auth:import。');
        noAuth.status = 503; noAuth.type = 'no_auth';
        throw noAuth;
    }
    const account = ready[accountRoundRobin % ready.length];
    accountRoundRobin++;
    session.accountId = account.id;
    return account;
}
// 将 Retry-After 响应头的值解析为以毫秒计的冷却时长；若缺失或
// 无法解析则返回 null。支持两种形式：增量秒数（例如 "120"）和
// HTTP 日期（例如 "Wed, 21 Oct 2025 07:28:00 GMT"）。下限为 1 秒。
function parseRetryAfterMs(retryAfterRaw) {
    if (!retryAfterRaw) return null;
    const raw = String(retryAfterRaw).trim();
    if (/^\d+$/.test(raw)) return Math.max(1000, Number(raw) * 1000);
    const t = Date.parse(raw);
    if (!Number.isNaN(t)) return Math.max(1000, t - Date.now());
    return null;
}
function markAccountFailure(account, status, reason = '', retryAfterRaw = null, fallbackCooldownMs = DEFAULT_ACCOUNT_COOLDOWN_MS) {
    if (!account) return;
    account.failures++;
    if ([401, 403, 429].includes(Number(status))) {
        // 出现 429 时，若存在有效的 Retry-After 响应头（秒数或 HTTP 日期）则遵循它；
        // 否则回退到环境变量配置的固定冷却时长。
        const retryMs = Number(status) === 429 ? parseRetryAfterMs(retryAfterRaw) : null;
        const cooldownMs = retryMs != null ? retryMs : fallbackCooldownMs;
        account.cooldownUntil = Date.now() + cooldownMs;
        console.log(`[account:${account.id}] 在 HTTP ${status} 后冷却 ${Math.round(cooldownMs / 1000)} 秒${reason ? ` (${reason})` : ''}${retryMs != null ? ' (Retry-After)' : ''}`);
    }
}
function hasOtherReadyAccount(accountId, now = Date.now()) {
    return accounts.some(a => a.id !== accountId && a.config.token && a.config.cookie && a.cooldownUntil <= now);
}
// 出现这类错误后，可在另一个账号上重放同一请求。
function isAccountLevelError(error) {
    return [401, 403, 429].includes(Number(error?.status));
}
async function readDeepSeekJsonResponse(resp, label, account) {
    const text = await resp.text();
    let json = null;
    if (text) {
        try { json = JSON.parse(text); }
        catch (e) {
            markAccountFailure(account, resp.status, label);
            throw new Error(`DeepSeek 返回了非 JSON 的${label}响应（HTTP ${resp.status}）。请运行 npm run doctor。开头字符： ${text.substring(0, 120)}`);
        }
    }
    if (!resp.ok) markAccountFailure(account, resp.status, label);
    return { json, text };
}
if (require.main === module && !IS_WUXIGPT) {
    loadDeepSeekConfig({ fatal: false });
}

function createSession() {
    return {
        id: null,
        parentMessageId: null,
        createdAt: null,
        messageCount: 0,
        accountId: null,
        history: [],
        lastActivityAt: Date.now(),
        // 已存在于远程对话中的客户端消息的指纹，
        // 以及启动该对话时所用系统提示词/工具的指纹。它们使后续
        // 请求只需发送其新消息（见 planSessionTurn）。
        sentMessageKeys: [],
        contextKey: null,
        // 远程对话所含全部内容的近似大小。
        remoteChars: 0,
        busy: false,
    };
}

function resetRemoteSession(session) {
    const failed = {
        failedSessionId: session.id,
        failedMessageCount: session.messageCount,
        accountId: session.accountId,
    };
    session.id = null;
    session.parentMessageId = null;
    session.createdAt = null;
    session.messageCount = 0;
    session.sentMessageKeys = [];
    session.contextKey = null;
    session.remoteChars = 0;
    // 保留本地恢复历史和固定的账号分配。远程
    // 对话可能不健康，但这并不使这两个本地提示失效。
    return failed;
}

function prepareSessionForPrompt(session, now = Date.now()) {
    if (!session || !session.id) return null;
    let reason = null;
    if (session.messageCount >= MAX_MESSAGE_DEPTH) reason = 'max_message_depth';
    else if (session.createdAt && now - session.createdAt > SESSION_TTL_MS) reason = 'session_ttl';
    else if ((session.remoteChars || 0) >= MAX_SESSION_CONTEXT_CHARS) reason = 'max_context_chars';
    if (!reason) return null;
    return { reason, ...resetRemoteSession(session) };
}

function getOrCreateAgentSession(agentId) {
    if (!sessions.has(agentId)) {
        sessions.set(agentId, createSession());
    }
    const session = sessions.get(agentId);
    session.lastActivityAt = Date.now();
    return session;
}

// 淘汰空闲会话，以免 Map（以客户端 IP / 用户 id 为键）在长期运行的进程中
// 无界增长。删除超过会话 TTL 2 倍时间未被触及的条目。
function sweepIdleSessions(maxIdleMs = SESSION_TTL_MS * 2) {
    const now = Date.now();
    let removed = 0;
    for (const [agentId, session] of sessions) {
        if (now - (session.lastActivityAt || 0) > maxIdleMs) { sessions.delete(agentId); removed++; }
    }
    if (removed) console.log(`[DS-API] 已清理 ${removed} 个空闲会话；剩余 ${sessions.size} 个`);
    return removed;
}

// solvePOW() 位于 lib/pow（编译模块缓存 + WASM 获取超时），
// 与 client.js 共用。调用形式为 solvePOW(challenge, wasmUrl)。

// DeepSeek Web 已于 2026-09-10 将其“快速”、“专家”和
// “识别”模式合并为单一的统一模式，并
// 于 2026-09-14 停用了 V4 Pro（#31）。现在每个请求都使用相同的
// model_type；只剩下“DeepThink”（thinking_enabled）和“Search”
// （search_enabled）两个开关。旧别名仍被接受，以便现有
// 客户端配置继续工作。DEEPSEEK_MODEL_TYPE 可覆盖发送到上游的
// model_type；将其设为空值则完全省略该字段。
const DEEPSEEK_MODEL_TYPE = String(process.env.DEEPSEEK_MODEL_TYPE ?? 'default').trim();
const UNIFIED_REAL_MODEL = 'DeepSeek-V4.1-Flash（DeepSeek Web 统一模式）';

function unifiedModel({ thinking = false, search = false, legacy = null } = {}) {
    let realModel = UNIFIED_REAL_MODEL;
    if (thinking) realModel += ' + DeepThink';
    if (search) realModel += ' + 联网搜索';
    if (legacy) realModel += `；旧别名：${legacy}`;
    return {
        model_type: DEEPSEEK_MODEL_TYPE,
        thinking_enabled: thinking,
        search_enabled: search,
        real_model: realModel,
        capabilities: { reasoning: thinking, web_search: search, files: true },
        supported: true,
        deprecated: Boolean(legacy),
    };
}

const MODEL_CONFIGS = {
    'deepseek-chat': unifiedModel(),
    'deepseek-default': unifiedModel(),
    'deepseek-v4-flash': unifiedModel(),
    'deepseek-v4.1-flash': unifiedModel(),
    'deepseek-v3': unifiedModel({ legacy: 'V3 已不再由 DeepSeek Web 提供' }),
    'deepseek-reasoner': unifiedModel({ thinking: true }),
    'deepseek-r1': unifiedModel({ thinking: true, legacy: 'DeepThink 的 R1 兼容名称' }),
    'deepseek-chat-search': unifiedModel({ search: true }),
    'deepseek-default-search': unifiedModel({ search: true }),
    'deepseek-reasoner-search': unifiedModel({ thinking: true, search: true }),
    'deepseek-r1-search': unifiedModel({ thinking: true, search: true, legacy: 'DeepThink 的 R1 兼容名称' }),
    // 专家模式和 V4 Pro 已取消；DeepSeek 将原专家模式用户引导至
    // DeepThink，并将 V4 Pro 的流量路由到 V4.1 Flash。
    'deepseek-expert': unifiedModel({ thinking: true, legacy: '专家模式已合并到统一模式' }),
    'deepseek-v4-pro': unifiedModel({ thinking: true, legacy: 'V4 Pro 已停用；由 V4.1 Flash 提供服务' }),
    'deepseek-expert-search': unifiedModel({ thinking: true, search: true, legacy: '专家模式已合并到统一模式' }),
    'deepseek-vision': {
        ...unifiedModel({ legacy: '识别模式已合并到统一模式' }),
        capabilities: { reasoning: false, web_search: false, files: true, vision: true },
        supported: IMAGE_UPLOAD_ENABLED,
        unavailable_reason: IMAGE_UPLOAD_ENABLED
            ? undefined
            : '图像上传已禁用。设置 DEEPSEEK_IMAGE_UPLOAD=1 即可向 DeepSeek Web 统一模式发送图像。',
    },
};

const SUPPORTED_MODEL_IDS = Object.keys(MODEL_CONFIGS).filter(id => MODEL_CONFIGS[id].supported);
const ALL_MODEL_CAPABILITIES = Object.fromEntries(Object.entries(MODEL_CONFIGS).map(([id, cfg]) => [id, {
    id,
    real_model: cfg.real_model,
    model_type: cfg.model_type,
    thinking_enabled: cfg.thinking_enabled,
    search_enabled: cfg.search_enabled,
    capabilities: cfg.capabilities,
    supported: cfg.supported,
    deprecated: cfg.deprecated === true,
    unavailable_reason: cfg.unavailable_reason || null,
}]));

function isAssistantOutputFragment(fragment) {
    return fragment
        && (fragment.type === 'RESPONSE' || fragment.type === 'SEARCH')
        && typeof fragment.content === 'string';
}

function isReasoningFragment(fragment) {
    return fragment
        && (fragment.type === 'THINK' || fragment.type === 'REASONING')
        && typeof fragment.content === 'string';
}

function isDeepSeekModelErrorEvent(event) {
    return event && event.type === 'error';
}

function createUpstreamHttpError(status, body = '', retryAfter = null) {
    const code = Number(status) || 502;
    const detail = String(body || '').replace(/\s+/g, ' ').trim().substring(0, 300);
    const type = code === 429
        ? 'rate_limit_error'
        : ((code === 401 || code === 403) ? 'authentication_error' : 'upstream_http_error');
    const error = new Error(`DeepSeek 上游 HTTP ${code}${detail ? `: ${detail}` : ''}`);
    error.status = code;
    error.type = type;
    if (retryAfter) error.retryAfter = retryAfter;
    return error;
}

function rebuildFragmentText(fragments) {
    const responseText = fragments
        .filter(isAssistantOutputFragment)
        .map(f => f.content)
        .join('');
    const thinkText = fragments
        .filter(isReasoningFragment)
        .map(f => f.content)
        .join('');
    return { responseText, thinkText };
}

function applyResponsePatchOperations(ops, appendFragments) {
    if (!Array.isArray(ops)) return false;
    let applied = false;
    for (const op of ops) {
        if (!op || typeof op !== 'object') continue;
        if (op.p === 'fragments' && op.o === 'APPEND' && op.v !== undefined) {
            appendFragments(op.v);
            applied = true;
        }
    }
    return applied;
}

function resolveModelConfig(model) {
    const requested = String(model || 'deepseek-chat').toLowerCase();
    return MODEL_CONFIGS[requested] || MODEL_CONFIGS['deepseek-chat'];
}
function isKnownModel(model) { return Object.prototype.hasOwnProperty.call(MODEL_CONFIGS, String(model || '').toLowerCase()); }
function isSupportedModel(model) { return resolveModelConfig(model).supported === true; }

// PoW 答案与单个补全请求绑定，因此每次补全
// （包括重建会话后的那次）都要解一个新的挑战。
async function createPowHeader(account, signal, targetPath = COMPLETION_PATH) {
    const cr = await dsFetch(dsUrl('/api/v0/chat/create_pow_challenge'), {
        method: 'POST', headers: account.headers, signal,
        body: JSON.stringify({ target_path: targetPath })
    });
    const chalText = await cr.text();
    if (!cr.ok) {
        markAccountFailure(account, cr.status, 'PoW 挑战', cr.headers.get('retry-after'));
        const error = createUpstreamHttpError(cr.status, chalText, cr.headers.get('retry-after'));
        error.message = `创建 PoW 挑战时出现 DeepSeek 认证/网络错误：HTTP ${cr.status}。请运行 npm run doctor。如果认证已过期，请运行 npm run auth 或 npm run auth:import。`;
        throw error;
    }
    let chalJson;
    try { chalJson = JSON.parse(chalText); }
    catch (e) { throw new Error(`DeepSeek 返回了非 JSON 的 PoW 响应。请运行 npm run doctor。开头字符： ${chalText.substring(0, 120)}`); }
    const challenge = chalJson?.data?.biz_data?.challenge;
    if (!challenge) {
        throw new Error('DeepSeek PoW 响应中没有 data.biz_data.challenge。认证可能已过期、可能需要验证码，或 DeepSeek 已更改 Web API。请运行 npm run doctor，然后运行 npm run auth。');
    }
    const answer = await solvePOW(challenge, account.config.wasmUrl);
    return Buffer.from(JSON.stringify({
        algorithm: challenge.algorithm, challenge: challenge.challenge,
        salt: challenge.salt, answer: answer,
        signature: challenge.signature, target_path: targetPath
    })).toString('base64');
}

function sleepWithSignal(ms, signal) {
    return new Promise((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error('请求已中止')); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

// 按 `account:imageHash` 保存已上传的文件 id，并在请求间共享：开启
// 新对话的回合不得重复上传相同的图像。
const UPLOADED_FILE_TTL_MS = 30 * 60 * 1000;
const UPLOADED_FILE_CACHE_MAX = 256;
const uploadedFileCache = new Map();
function getCachedUpload(key) {
    const entry = uploadedFileCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > UPLOADED_FILE_TTL_MS) { uploadedFileCache.delete(key); return null; }
    return entry.id;
}
function setCachedUpload(key, id) {
    uploadedFileCache.delete(key);
    uploadedFileCache.set(key, { id, at: Date.now() });
    while (uploadedFileCache.size > UPLOADED_FILE_CACHE_MAX) uploadedFileCache.delete(uploadedFileCache.keys().next().value);
}

// fetch_files 响应中某个已上传文件的状态。防御式读取：
// Web API 曾返回列表，也曾返回以 id 为键的映射。
function extractUploadedFileStatus(json, fileId) {
    const biz = json?.data?.biz_data;
    const list = Array.isArray(biz?.files) ? biz.files
        : Array.isArray(biz) ? biz
        : (biz && typeof biz === 'object' && biz[fileId]) ? [biz[fileId]]
        : (biz && (biz.id || biz.file_id)) ? [biz] : [];
    const entry = list.find(file => file && (file.id === fileId || file.file_id === fileId)) || (list.length === 1 ? list[0] : null);
    return { status: String(entry?.status || '').toUpperCase(), error: entry?.error_msg || entry?.error || null };
}

// DeepSeek 可能在 HTTP 200 的业务错误信封中报告限流。
// 仅当数字 biz_code 表明信封为错误时才读取消息；
// 绝不检查正常成功响应内容中是否有表示限流的文本。
function throwIfImageBusinessRateLimited(account, resp, json) {
    const bizCode = json?.data?.biz_code;
    if (!Number.isSafeInteger(bizCode) || bizCode === 0) return;
    const bizData = json?.data?.biz_data;
    const message = [
        json?.data?.biz_msg, json?.data?.biz_message, json?.data?.message, json?.data?.msg,
        bizData?.biz_msg, bizData?.biz_message, bizData?.message, bizData?.msg, bizData?.error_msg,
    ].find(value => typeof value === 'string' && value.length <= 2048);
    if (!message || !isRateLimitError(message)) return;
    // 不要在代理错误或日志中暴露上游信封文本。
    throwIfRateLimited(account, resp.status, `Too many messages（DeepSeek 业务代码 ${bizCode}）`, resp.headers.get('retry-after'));
}

const FILE_READY_STATUS = /^(?:SUCCESS|PARSED|DONE|COMPLETED?|FINISHED|READY)$/;
const FILE_FAILED_STATUS = /FAIL|ERROR|REJECT|UNSUPPORT|INVALID|EMPTY/;

// 使用拥有该对话的账号上传一张图像，然后等待
// DeepSeek 处理完成。返回供 ref_file_ids 使用的文件 id。
async function uploadImageToDeepSeek(account, image, signal, deadlineAt = Infinity) {
    const powB64 = await createPowHeader(account, signal, FILE_UPLOAD_PATH);
    const form = new FormData();
    form.append('file', new Blob([image.data], { type: image.mime }), image.filename);
    const headers = { ...account.headers, 'X-DS-PoW-Response': powB64, 'x-file-size': String(image.data.length) };
    delete headers['Content-Type'];  // fetch 会设置 multipart 边界
    const resp = await dsFetch(dsUrl(FILE_UPLOAD_PATH), { method: 'POST', headers, body: form, signal }, DS_FILE_TIMEOUT_MS);
    const { json, text } = await readDeepSeekJsonResponse(resp, '文件上传', account);
    if (!resp.ok) {
        throwIfRateLimited(account, resp.status, text, resp.headers.get('retry-after'));
        throw createUpstreamHttpError(resp.status, text, resp.headers.get('retry-after'));
    }
    throwIfImageBusinessRateLimited(account, resp, json);
    const biz = json?.data?.biz_data;
    const fileId = biz?.id || biz?.file_id || biz?.file?.id;
    if (!fileId) throw new Error(`DeepSeek 文件上传未返回文件 id。开头字符： ${String(text || '').substring(0, 160)}`);

    let { status } = { status: String(biz?.status || '').toUpperCase() };
    const deadline = Math.min(Date.now() + DS_FILE_TIMEOUT_MS, deadlineAt);
    const statusHeaders = { ...account.headers };
    delete statusHeaders['Content-Type'];
    while (!FILE_READY_STATUS.test(status)) {
        if (FILE_FAILED_STATUS.test(status)) throw new Error(`DeepSeek 无法处理该图像（状态 ${status}）`);
        if (Date.now() > deadline) throw timeoutError('DeepSeek 未能及时完成图像处理');
        await sleepWithSignal(DS_FILE_POLL_MS, signal);
        const pr = await dsFetch(dsUrl(`/api/v0/file/fetch_files?file_ids=${encodeURIComponent(fileId)}`), { method: 'GET', headers: statusHeaders, signal });
        const polled = await readDeepSeekJsonResponse(pr, '文件状态', account);
        if (!pr.ok) {
            throwIfRateLimited(account, pr.status, polled.text, pr.headers.get('retry-after'));
            throw createUpstreamHttpError(pr.status, polled.text, pr.headers.get('retry-after'));
        }
        throwIfImageBusinessRateLimited(account, pr, polled.json);
        const state = extractUploadedFileStatus(polled.json, fileId);
        status = state.status;
        if (state.error && FILE_FAILED_STATUS.test(status)) throw new Error(`DeepSeek 无法处理该图像：${state.error}`);
    }
    return fileId;
}

// 每个账号只上传一次请求中的图像（文件属于
// 上传它们的账号）。
async function uploadImagesForAccount(account, images, signal, agentTag, deadlineAt = Infinity) {
    if (!images || images.length === 0) return [];
    const ids = [];
    let uploaded = 0;
    try {
        for (const image of images) {
            const key = `${account.id}:${image.hash}`;
            let id = getCachedUpload(key);
            if (!id) {
                // 上传计入请求的总体截止时间。
                if (Date.now() > deadlineAt) throw timeoutError('上传图像时已达到请求截止时间');
                id = await uploadImageToDeepSeek(account, image, signal, deadlineAt);
                setCachedUpload(key, id);
                uploaded++;
            }
            ids.push(id);
        }
    } catch (error) {
        if (signal?.aborted || isAccountLevelError(error) || isTimeoutError(error)) throw error;
        const failure = new Error(`DeepSeek 图像上传失败：${error.message}`);
        failure.status = 502;
        failure.type = 'image_upload_failed';
        throw failure;
    }
    if (uploaded) console.log(`${agentTag} 已向 DeepSeek 上传 ${uploaded} 张图像`);
    return ids;
}

async function createRemoteChat(session, account, agentTag, label = '会话创建', signal) {
    const sr = await dsFetch(dsUrl('/api/v0/chat_session/create'), {
        method: 'POST', headers: account.headers, body: '{}', signal,
    });
    const { json: sessionData, text: sessionText } = await readDeepSeekJsonResponse(sr, label, account);
    const createdSessionId = sessionData?.data?.biz_data?.chat_session?.id || sessionData?.data?.biz_data?.id;
    if (!sr.ok || !createdSessionId) {
        const error = sr.ok ? new Error('') : createUpstreamHttpError(sr.status, sessionText, sr.headers.get('retry-after'));
        error.message = `无法创建 DeepSeek 对话会话（HTTP ${sr.status}）。认证可能已过期或被验证码拦截。请运行 npm run doctor，然后运行 npm run auth。开头字符： ${String(sessionText || '').substring(0, 120)}`;
        throw error;
    }
    session.id = createdSessionId;
    session.accountId = account.id;
    session.parentMessageId = null;
    session.createdAt = Date.now();
    session.messageCount = 0;
    session.sentMessageKeys = [];
    session.contextKey = null;
    session.remoteChars = 0;
    console.log(`${agentTag} 已创建新会话：${session.id}`);
}

async function postCompletion(session, account, modelCfg, promptText, signal, refFileIds = []) {
    const powB64 = await createPowHeader(account, signal);
    throwIfAborted(signal);
    const payload = {
        chat_session_id: session.id,
        parent_message_id: session.parentMessageId,
        prompt: promptText, ref_file_ids: refFileIds,
        thinking_enabled: modelCfg.thinking_enabled, search_enabled: modelCfg.search_enabled,
        action: null, preempt: false,
    };
    if (modelCfg.model_type) payload.model_type = modelCfg.model_type;
    return dsFetchStream(dsUrl('/api/v0/chat/completion'), {
        method: 'POST',
        headers: { ...account.headers, 'X-DS-PoW-Response': powB64 },
        body: JSON.stringify(payload),
        signal,
    });
}

// DeepSeek 以 HTTP 400（而非 429）回应 "too many messages"。重建
// 对话只会再浪费一个请求：让该账号短暂冷却，以便
// 调用方可以故障转移或返回 429。认证失败仍按其自身方式处理。
function throwIfRateLimited(account, status, errText, retryAfter) {
    if ([401, 403, 429].includes(Number(status)) || !isRateLimitError(errText)) return;
    markAccountFailure(account, 429, '已限流', retryAfter, RATE_LIMIT_COOLDOWN_MS);
    throw createUpstreamHttpError(429, errText, retryAfter || String(Math.ceil(RATE_LIMIT_COOLDOWN_MS / 1000)));
}

// attachments：{ delta, full, deadlineAt } — 在复用对话中引用的图像
// （delta）或在新对话中引用的图像（full），以及上传必须放弃的时间。
async function askDeepSeekStream(prompt, agentId, model = 'deepseek-default', freshSessionPrompt = prompt, session = getOrCreateAgentSession(agentId), signal = null, attachments = null) {
    const modelCfg = resolveModelConfig(model);
    const hadRemoteSession = Boolean(session.id);
    const account = selectAccountForSession(session);
    account.lastUsedAt = Date.now();
    const agentTag = `[${agentId}/acct:${account.id}]`;

    // 通常此轮换在构建提示词之前执行，以便注入本地
    // 恢复历史。保留此防护，以应对直接调用方以及
    // 在此期间可能已推进同一会话的并发请求。
    const rollover = prepareSessionForPrompt(session);
    const accountRotationReset = hadRemoteSession && !session.id && !rollover;
    // 全新的远程对话没有对先前回合的记忆，因此它始终
    // 接收自包含的提示词。
    const startsFreshChat = !session.id;
    let effectivePrompt = startsFreshChat ? freshSessionPrompt : prompt;
    if (accountRotationReset) {
        console.log(`${agentTag} 账号轮换已重置先前的远程会话；正在使用恢复提示词。`);
    }
    if (rollover) {
        console.log(`${agentTag} 会话 ${rollover.failedSessionId} 已在上游调用前重置（${rollover.reason}）。`);
    }

    // 先上传图像：上传失败不得留下一个空对话。
    const images = attachments ? (startsFreshChat ? attachments.full : attachments.delta) : [];
    const refFileIds = await uploadImagesForAccount(account, images, signal, agentTag, attachments?.deadlineAt);

    if (!session.id) {
        await createRemoteChat(session, account, agentTag, '会话创建', signal);
    } else {
        console.log(`${agentTag} 复用会话：${session.id}（父消息：${session.parentMessageId}，消息数 #${session.messageCount}）`);
    }

    const resp = await postCompletion(session, account, modelCfg, effectivePrompt, signal, refFileIds);

    if (resp.status !== 200) {
        // 传递 Retry-After，使 429 遵循服务器要求的冷却（#16）。
        const retryAfter = resp.headers.get('retry-after');
        markAccountFailure(account, resp.status, '补全', retryAfter);
        const errText = await readUpstreamText(resp);
        throwIfAborted(signal);
        console.log(`${agentTag} 会话错误（${resp.status}）： ${errText.substring(0, 100)}`);
        throwIfRateLimited(account, resp.status, errText, retryAfter);
        // 远程对话可能已过期或溢出：使用完整提示词
        // 新建一个对话一次。认证和限流状态则原样上报。
        if (resp.status === 400 || resp.status === 404 || resp.status === 500) {
            console.log(`${agentTag} 会话 ${session.id} 已过期。正在创建新会话……`);
            resetRemoteSession(session);
            await createRemoteChat(session, account, agentTag, '会话重建', signal);
            effectivePrompt = freshSessionPrompt;
            const fullRefFileIds = attachments
                ? await uploadImagesForAccount(account, attachments.full, signal, agentTag, attachments.deadlineAt)
                : [];
            const resp2 = await postCompletion(session, account, modelCfg, effectivePrompt, signal, fullRefFileIds);
            if (!resp2.ok) {
                const retryAfter2 = resp2.headers.get('retry-after');
                markAccountFailure(account, resp2.status, '会话重建后的补全', retryAfter2);
                const errText2 = await readUpstreamText(resp2);
                resetRemoteSession(session);
                throwIfAborted(signal);
                throwIfRateLimited(account, resp2.status, errText2, retryAfter2);
                throw createUpstreamHttpError(resp2.status, errText2, retryAfter2);
            }
            session.remoteChars += effectivePrompt.length;
            return { resp: resp2, agentId, account, promptUsed: effectivePrompt, freshSessionReset: true };
        }
        // 响应体已被消费用于诊断，因此返回此 Response
        // 会把已锁定的流交给 readDeepSeekResponse。应改为上报带类型的
        // 错误，并保留真实的上游状态/Retry-After。
        throw createUpstreamHttpError(resp.status, errText, retryAfter);
    }

    session.remoteChars += effectivePrompt.length;
    return { resp, agentId, account, promptUsed: effectivePrompt, freshSessionReset: startsFreshChat };
}

// === 工具调用支持 ===

const TOOL_SCHEMA_ANNOTATION_KEYS = new Set(['description', 'examples', '$comment', 'title']);
const TOOL_SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const TOOL_SCHEMA_ARRAY_KEYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const TOOL_SCHEMA_SINGLE_KEYS = new Set([
    'additionalItems', 'additionalProperties', 'contains', 'contentSchema', 'else', 'if',
    'items', 'not', 'propertyNames', 'then', 'unevaluatedItems', 'unevaluatedProperties',
]);

function compactToolSchema(value) {
    if (Array.isArray(value)) return value.map(compactToolSchema);
    if (!value || typeof value !== 'object') return value;
    const compact = {};
    for (const [key, child] of Object.entries(value)) {
        // 描述/示例在大型智能体工具负载中占主导，但不影响
        // 参数校验。只遍历其值本身为 schema 的关键字。
        // const/enum/default 下的字面实例值
        // 必须保持逐字节等价，即使它们包含名为
        // "description" 或 "title" 的字段。
        if (TOOL_SCHEMA_ANNOTATION_KEYS.has(key)) continue;
        if (TOOL_SCHEMA_MAP_KEYS.has(key) && child && typeof child === 'object' && !Array.isArray(child)) {
            compact[key] = Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, compactToolSchema(schema)]));
        } else if (TOOL_SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(child)) {
            compact[key] = child.map(compactToolSchema);
        } else if (TOOL_SCHEMA_SINGLE_KEYS.has(key)) {
            compact[key] = Array.isArray(child) ? child.map(compactToolSchema) : compactToolSchema(child);
        } else if (key === 'dependencies' && child && typeof child === 'object' && !Array.isArray(child)) {
            compact[key] = Object.fromEntries(Object.entries(child).map(([name, dependency]) => [
                name,
                Array.isArray(dependency) ? dependency : compactToolSchema(dependency),
            ]));
        } else {
            compact[key] = child;
        }
    }
    return compact;
}

const TOOL_CALL_FORMAT = '{"tool_call":{"name":"<function_name>","arguments":{...}}}';

function formatToolDefinitions(tools, parallel = false, web = false) {
    if (!tools || tools.length === 0) return '';
    const rawSchemaChars = tools.reduce((total, tool) => {
        try { return total + JSON.stringify(tool?.function?.parameters || {}).length; }
        catch (e) { return total; }
    }, 0);
    const compactSchemas = rawSchemaChars > Math.floor(MAX_UPSTREAM_PROMPT_CHARS * 0.4);
    let text = '\n\n--- TOOL REQUEST SYSTEM ---\n';
    text += 'You are an AI that ONLY REASONS and REQUESTS tool executions. You do NOT run any commands yourself.\n';
    text += 'When you need data from the local server or need to change something there, REQUEST ' + (parallel ? 'one or more tool calls' : 'exactly one tool call') + ' using exactly this JSON format:\n';
    text += `${TOOL_CALL_FORMAT}\n\n`;
    text += 'Your response will be sent to the local gateway, which executes the command and sends the output back in the next message.\n\n';
    text += 'RULES:\n';
    text += '1. You ONLY output the tool request — you never run anything yourself\n';
    text += '2. Do NOT simulate, guess, or fabricate command output — wait for the actual result\n';
    text += web ? '3. Tools run on the client. Use only the declared names and parameters.\n' : '3. The tool runs on ' + SERVER_HOST + ' (' + SERVER_PUBLIC_IP + '), the local server — NOT on DeepSeek\n';
    text += '4. After the tool executes, the result will be sent to you as a new message starting with [Tool Result]\n';
    text += '5. A tool request contains nothing but that JSON: no explanation before or after it, no Markdown code fence, ' + (parallel ? 'one JSON object' : 'one tool') + ' per response\n';
    text += '6. Arguments must be valid JSON: escape backslashes (C:\\\\Users\\\\me), double quotes and newlines (\\n) inside strings. Keep arguments compact.\n';
    text += '7. When no tool is needed (for example the task is finished), answer normally in plain text without any tool_call JSON\n\n';
    text += 'Available functions:\n';
    for (const tool of tools) {
        if (tool.type === 'function' && tool.function) {
            const fn = tool.function;
            text += `\n## ${fn.name}\n`;
            const description = String(fn.description || '').replace(/\s+/g, ' ').trim();
            text += `${description.length > 500 ? description.substring(0, 497) + '...' : description}\n`;
            if (fn.parameters) {
                text += `Parameters: ${JSON.stringify(compactSchemas ? compactToolSchema(fn.parameters) : fn.parameters)}\n`;
            }
        }
    }
    text += '\n--- END TOOL REQUEST SYSTEM ---\n';
    text += `\nREMEMBER: Request a tool only with ${TOOL_CALL_FORMAT}. Never simulate results.`;
    return text;
}

// 附加到长寿命远程对话的后续回合。完整的工具
// 手册位于该对话的开头；若没有简短的提醒，DeepSeek
// 会逐渐偏离协议并以代码块作答（#30）。
function formatToolReminder(tools) {
    const names = (tools || [])
        .filter(tool => tool?.type === 'function' && tool.function?.name)
        .map(tool => tool.function.name);
    if (names.length === 0) return '';
    let list = names.join(', ');
    if (list.length > 1500) list = list.substring(0, 1497) + '...';
    return `[Tool reminder] Available tools: ${list}. To use one, reply with ONLY ${TOOL_CALL_FORMAT} (valid JSON, one tool, nothing else). Otherwise answer normally. Never invent tool results.`;
}

const MAX_TOOL_MARKUP_CHARS = 256 * 1024;
const MAX_TOOL_ARGUMENT_CHARS = 128 * 1024;
const MAX_TOOL_JSON_CANDIDATES = 32;
const MAX_DSML_PARAMETERS = 128;
const MAX_DSML_STRUCTURAL_TAGS = MAX_DSML_PARAMETERS * 2 + 16;
const MAX_DSML_TAG_CHARS = 2048;

function extractBalancedJsonAt(text, startIndex) {
    if (text[startIndex] !== '{') return null;
    let braceDepth = 0;
    let inString = false;
    let escape = false;
    for (let i = startIndex; i < text.length; i++) {
        const ch = text[i];
        if (escape) { escape = false; continue; }
        if (ch === '\\' && inString) { escape = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (!inString) {
            if (ch === '{') braceDepth++;
            if (ch === '}') {
                braceDepth--;
                if (braceDepth === 0) return text.substring(startIndex, i + 1);
            }
        }
    }
    return null;
}

// 一次线性扫描得到顶层平衡对象。`accept` 过滤哪些
// 对象计入 maxObjects，以免满是代码花括号的长回答
// 在真正的候选对象出现前耗尽预算。
function extractBalancedJsonObjects(text, maxObjects = MAX_TOOL_JSON_CANDIDATES, accept = null) {
    const objects = [];
    let start = -1;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (start === -1) {
            if (ch === '{') {
                start = i;
                depth = 1;
                inString = false;
                escape = false;
            }
            continue;
        }
        if (escape) { escape = false; continue; }
        if (ch === '\\' && inString) { escape = true; continue; }
        if (ch === '"') { inString = !inString; continue; }
        if (inString) continue;
        if (ch === '{') depth++;
        if (ch === '}') {
            depth--;
            if (depth === 0) {
                const object = text.substring(start, i + 1);
                if (!accept || accept(object)) {
                    objects.push(object);
                    if (objects.length >= maxObjects) return objects;
                }
                start = -1;
            }
        }
    }
    return objects;
}

const VALID_JSON_ESCAPE = /^(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/;
const TOOL_ENVELOPE_KEY_RE = /["'](?:tool_call|tool_calls|function_call)["']\s*:/;

function repairJsonStringBody(body) {
    // 诸如 Windows 路径之类的原始文本：此时该字符串中的单个反斜杠
    // 是字面字符，因此 "C:\new\tmp" 会保留它们，而不会变成换行加
    // 制表符。无歧义的转义 \\, \" and \uXXXX 保留其 JSON 含义。
    // 原始文本的迹象：无效转义（\g, \d, \U ...), a \b or \f
    // 转义（退格/换页绝不会出现在工具参数中），或一个
    // 以驱动器路径形式开头的值（C:\...).
    let rawBackslashes = /^[A-Za-z]:\\(?!\\)/.test(body);
    for (let k = 0; !rawBackslashes && k < body.length; k++) {
        if (body[k] !== '\\') continue;
        const next = body.substring(k + 1, k + 6);
        if (!VALID_JSON_ESCAPE.test(next) || next[0] === 'b' || next[0] === 'f') rawBackslashes = true;
        k++;
    }
    let result = '';
    for (let k = 0; k < body.length; k++) {
        const c = body[k];
        if (c === '\\') {
            if (rawBackslashes && !/^(?:["\\]|u[0-9a-fA-F]{4})/.test(body.substring(k + 1, k + 6))) {
                result += '\\\\';
            } else {
                result += c + (body[k + 1] ?? '');
                k++;
            }
            continue;
        }
        const code = c.charCodeAt(0);
        if (code < 0x20) {
            result += c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : '\\u' + code.toString(16).padStart(4, '0');
            continue;
        }
        result += c;
    }
    return result;
}

// 修复 DeepSeek 在其他方面格式良好的工具 JSON 中犯的两个错误：
// 未转义的反斜杠（Windows 路径，#30），以及字符串值内的原始
// 换行/制表符（多行代码）。绝不改变字符串之外的结构。
function repairJsonText(raw) {
    const text = String(raw || '');
    let out = '';
    let changed = false;
    let i = 0;
    while (i < text.length) {
        if (text[i] !== '"') { out += text[i++]; continue; }
        let j = i + 1;
        while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
        if (j >= text.length) { out += text.substring(i); break; }
        const body = text.substring(i + 1, j);
        const fixed = repairJsonStringBody(body);
        if (fixed !== body) changed = true;
        out += `"${fixed}"`;
        i = j + 1;
    }
    return changed ? out : text;
}

// 即使 JSON 语法有效，只要字符串明显是原始
// Windows 路径（"C:\files\bin" 可解析，但会变成换页符和退格符）。
function parseJsonLenient(raw) {
    let parsed;
    let error = null;
    try { parsed = JSON.parse(raw); } catch (e) { error = e; }
    const repaired = repairJsonText(raw);
    if (repaired !== raw) {
        try { return JSON.parse(repaired); }
        catch (e) { /* 回退到严格解析的结果或错误 */ }
    }
    if (error) throw error;
    return parsed;
}

// wuxigpt 页面模型会混合两种引号：弯引号 “ ” 做 JSON 结构，
// ASCII 直引号做字符串内容（如 python -c "..."），且字符串里
// 可能有原始换行。本修复把弯引号视为结构边界，内嵌直引号
// 自动转义，字符串内的原始换行/制表符转义，产出一个可解析 JSON。
function repairLooseQuotes(raw) {
    const text = String(raw || '');
    let out = '';
    let inString = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '“' || c === '”' || c === '＂') {
            out += '"';
            inString = !inString;
            continue;
        }
        if (!inString) {
            if (c === '"') { out += '"'; inString = true; }
            else out += c;
            continue;
        }
        // 字符串内部
        if (c === '\\') { out += c + (text[i + 1] ?? ''); i++; continue; }
        if (c === '"') {
            // 内嵌直引号一律是内容（如 python 列表 ["序号", ...]），
            // 不能用「后面跟 , : } ]」来猜结束——嵌在命令里的代码
            // 满是这种组合。结构只靠弯引号开闭。
            out += '\\"';
            continue;
        }
        if (c === '\n') { out += '\\n'; continue; }
        if (c === '\r') { out += '\\r'; continue; }
        if (c === '\t') { out += '\\t'; continue; }
        out += c;
    }
    return out;
}

// 先按原样宽松解析；失败时用宽松引号修复重试（wuxigpt 工具回复专用）。
function parseLooseJson(raw) {
    try { return parseJsonLenient(raw); }
    catch (e) {
        const fixed = repairLooseQuotes(raw);
        if (fixed === String(raw || '')) throw e;
        return parseJsonLenient(fixed);
    }
}

function buildToolCall(name, args = {}) {
    const toolName = typeof name === 'string' ? name.trim() : '';
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(toolName)) return null;
    let parsedArgs = args;
    if (typeof parsedArgs === 'string') {
        if (parsedArgs.length > MAX_TOOL_ARGUMENT_CHARS) return null;
        try { parsedArgs = parseJsonLenient(parsedArgs); } catch (e) { return null; }
    }
    if (parsedArgs === null || parsedArgs === undefined) parsedArgs = {};
    if (typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) return null;
    let serialized;
    try { serialized = JSON.stringify(parsedArgs); } catch (e) { return null; }
    if (serialized.length > MAX_TOOL_ARGUMENT_CHARS) return null;
    return { name: toolName, arguments: serialized };
}

function coerceToolCallObject(obj, { allowBare = false } = {}) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    let candidate = null;
    if (Object.prototype.hasOwnProperty.call(obj, 'tool_call')) {
        candidate = obj.tool_call;
    } else if (Object.prototype.hasOwnProperty.call(obj, 'function_call')) {
        candidate = obj.function_call;
    } else if (Object.prototype.hasOwnProperty.call(obj, 'tool_calls')) {
        if (!Array.isArray(obj.tool_calls) || obj.tool_calls.length !== 1) return null;
        candidate = obj.tool_calls[0];
    } else if (allowBare) {
        candidate = obj;
    }
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
    const fn = candidate.function && typeof candidate.function === 'object'
        ? candidate.function
        : candidate;
    return buildToolCall(
        fn.name ?? candidate.name,
        fn.arguments ?? candidate.arguments ?? candidate.input ?? {}
    );
}

function parseJsonToolCandidate(raw, label = 'json', options = {}) {
    if (!raw) return null;
    try {
        const parsed = parseJsonLenient(raw);
        const tc = coerceToolCallObject(parsed, options);
        if (tc) {
            console.log(`[parseToolCall] 成功 ${label}: ${tc.name} (args=${tc.arguments.length} 字符)`);
            return tc;
        }
    } catch (e) {
        // 含源代码的回答里满是花括号。只报告本意是工具调用的候选,
        // 而不是每个 C#/JS 代码块 (#30)。
        if (options.allowBare || TOOL_ENVELOPE_KEY_RE.test(raw)) {
            console.log(`[parseToolCall] ${label} JSON.parse 失败: ${e.message.substring(0, 100)}`);
        }
    }
    return null;
}

function canonicalizeToolMarkupTag(rawTag) {
    let token = String(rawTag || '').trim()
        .replace(/｜/g, '|')
        .replace(/[“”＂]/g, '"')
        .replace(/[‘’＇]/g, "'");
    let closing = false;
    if (token.startsWith('/')) {
        closing = true;
        token = token.substring(1).trim();
    }
    token = token.replace(/^\|+\s*DSML\s*\|+\s*/i, '');
    if (token.startsWith('/')) {
        closing = true;
        token = token.substring(1).trim();
    }
    token = token.replace(/^DSML(?=(?:tool[\s_-]*calls|function[\s_-]*calls|invoke|parameter)\b)/i, '');

    if (!closing && /^name\s*=/i.test(token)) return `<direct ${token}>`;

    const semantic = token.match(/^(?:(?:[A-Za-z_][\w.-]*):)?(tool[\s_-]*calls|function[\s_-]*calls|invoke|parameter)\b([\s\S]*)$/i);
    if (!semantic) return null;
    const localName = semantic[1].replace(/[\s_-]/g, '').toLowerCase();
    const canonicalName = localName === 'toolcalls' || localName === 'functioncalls'
        ? 'tool_calls'
        : localName;
    const attrs = closing ? '' : semantic[2];
    return `<${closing ? '/' : ''}${canonicalName}${attrs}>`;
}

function normalizeToolMarkupTags(text) {
    const withAsciiAngles = String(text || '').replace(/＜/g, '<').replace(/＞/g, '>');
    return withAsciiAngles.replace(/<([^<>]{0,1024})>/g, (whole, rawTag) => {
        const canonical = canonicalizeToolMarkupTag(rawTag);
        return canonical || whole;
    });
}

function decodeDsmlValue(value) {
    return String(value || '')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&');
}

function decodeDsmlParameterValue(value) {
    const raw = String(value || '');
    const cdata = raw.trim().match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i);
    return cdata ? cdata[1] : decodeDsmlValue(raw);
}

function getMarkupAttribute(attrs, attribute) {
    const match = String(attrs || '').match(new RegExp(`\\b${attribute}\\s*=\\s*(["'])([^"']+)\\1`, 'i'));
    return match ? match[2] : null;
}

function readDsmlTagAt(text, start) {
    if (text[start] !== '<') return null;
    const prefix = text.substring(start + 1, Math.min(text.length, start + 40)).trimStart();
    if (!/^\/?(?:tool_calls|invoke|parameter|direct)\b/i.test(prefix)) return null;
    let quote = null;
    let end = -1;
    const scanEnd = Math.min(text.length, start + MAX_DSML_TAG_CHARS + 1);
    for (let i = start + 1; i < scanEnd; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '>') {
            end = i;
            break;
        }
    }
    if (end === -1) return { invalid: true };

    let token = text.substring(start + 1, end).trim();
    let closing = false;
    if (token.startsWith('/')) {
        closing = true;
        token = token.substring(1).trim();
    }
    let selfClosing = false;
    if (!closing && token.endsWith('/')) {
        selfClosing = true;
        token = token.substring(0, token.length - 1).trim();
    }
    const match = token.match(/^(tool_calls|invoke|parameter|direct)\b([\s\S]*)$/i);
    if (!match) return null;
    return {
        name: match[1].toLowerCase(),
        attrs: closing ? '' : match[2],
        closing,
        selfClosing,
        start,
        end: end + 1,
    };
}

function scanDsmlStructuralTags(text) {
    const tags = [];
    const value = String(text || '');
    for (let i = 0; i < value.length;) {
        if (value.substring(i, i + 9).toUpperCase() === '<![CDATA[') {
            const cdataEnd = value.indexOf(']]>', i + 9);
            if (cdataEnd === -1) return null;
            i = cdataEnd + 3;
            continue;
        }
        if (value[i] !== '<') {
            i++;
            continue;
        }
        const tag = readDsmlTagAt(value, i);
        if (!tag) {
            i++;
            continue;
        }
        if (tag.invalid) return null;
        tags.push(tag);
        if (tags.length > MAX_DSML_STRUCTURAL_TAGS) return null;
        i = tag.end;
    }
    return tags;
}

function parseDsmlParameter(attrs, rawBody, args, seenNames) {
    const parameterName = getMarkupAttribute(attrs, 'name');
    if (!parameterName || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(parameterName) || seenNames.has(parameterName)) return false;
    seenNames.add(parameterName);
    const stringMode = getMarkupAttribute(attrs, 'string');
    const rawValue = decodeDsmlParameterValue(rawBody);
    if (rawValue.length > MAX_TOOL_ARGUMENT_CHARS) return false;
    let value = rawValue;
    if (stringMode && stringMode.toLowerCase() === 'false') {
        try { value = parseJsonLenient(rawValue.trim()); } catch (e) { return false; }
    }
    args[parameterName] = value;
    return true;
}

function parseDsmlInvoke(name, body) {
    const structuralTags = scanDsmlStructuralTags(body);
    if (!structuralTags) return null;
    const parameterTags = structuralTags.filter(tag => tag.name === 'parameter');
    if (structuralTags.some(tag => tag.name !== 'parameter')) return null;

    const args = {};
    let parameterCount = 0;
    const seenNames = new Set();
    let cursor = 0;
    for (let i = 0; i < parameterTags.length; i += 2) {
        const opening = parameterTags[i];
        const closing = parameterTags[i + 1];
        if (!opening || opening.closing || opening.selfClosing || !closing || !closing.closing) return null;
        if (body.substring(cursor, opening.start).trim()) return null;
        parameterCount++;
        if (parameterCount > MAX_DSML_PARAMETERS) return null;
        if (!parseDsmlParameter(opening.attrs, body.substring(opening.end, closing.start), args, seenNames)) return null;
        cursor = closing.end;
    }
    if (parameterCount > 0) {
        if (body.substring(cursor).trim()) return null;
        return buildToolCall(name, args);
    }

    const decodedBody = decodeDsmlValue(body).trim();
    if (!decodedBody) return buildToolCall(name, {});
    const objects = extractBalancedJsonObjects(decodedBody, 2);
    if (objects.length !== 1 || decodedBody !== objects[0]) return null;
    try { return buildToolCall(name, parseJsonLenient(objects[0])); }
    catch (e) { return null; }
}

function extractToolCallScope(normalized) {
    const tags = scanDsmlStructuralTags(normalized);
    if (!tags) return null;
    const wrappers = tags.filter(tag => tag.name === 'tool_calls');
    const openings = wrappers.filter(tag => !tag.closing);
    const closings = wrappers.filter(tag => tag.closing);
    if (openings.length > 0) {
        if (openings.length !== 1 || openings[0].selfClosing || closings.length === 0) return null;
        const opening = openings[0];
        const closing = closings[closings.length - 1];
        if (wrappers.some(tag => tag.closing && tag.start < opening.end) || closing.start < opening.end) return null;
        if (tags.some(tag => tag.name !== 'tool_calls' && (tag.start < opening.end || tag.start >= closing.start))) return null;
        return normalized.substring(opening.end, closing.start);
    }
    // 窄修复: 仅当闭合包装标签存在时, 才容忍开包装标签缺失。
    // 没有这个哨兵的裸 invoke 绝不可执行。
    if (closings.length > 0) {
        const closing = closings[closings.length - 1];
        const invokeOpenings = tags.filter(tag => tag.name === 'invoke' && !tag.closing && tag.start < closing.start);
        if (invokeOpenings.length === 1 && !invokeOpenings[0].selfClosing) {
            if (tags.some(tag => tag.name !== 'tool_calls' && (tag.start < invokeOpenings[0].start || tag.start >= closing.start))) return null;
            return normalized.substring(invokeOpenings[0].start, closing.start);
        }
    }
    return null;
}

function parseDsmlToolCall(text) {
    if (String(text || '').length > MAX_TOOL_MARKUP_CHARS) return null;
    const normalized = normalizeToolMarkupTags(text);
    const scope = extractToolCallScope(normalized);
    if (scope === null) return null;
    const tags = scanDsmlStructuralTags(scope);
    if (!tags || tags.length === 0) return null;
    const first = tags[0];
    if (scope.substring(0, first.start).trim()) return null;

    if (first.name === 'invoke' && !first.closing && !first.selfClosing) {
        const invokeTags = tags.filter(tag => tag.name === 'invoke');
        if (invokeTags.length !== 2 || invokeTags[0] !== first || invokeTags[1].closing !== true) return null;
        const closing = invokeTags[1];
        if (scope.substring(closing.end).trim()) return null;
        if (tags.some(tag => (tag.name === 'tool_calls' || tag.name === 'direct'))) return null;
        const parsed = parseDsmlInvoke(getMarkupAttribute(first.attrs, 'name'), scope.substring(first.end, closing.start));
        if (parsed) {
            console.log(`[parseToolCall] 成功 dsml: ${parsed.name} (args=${parsed.arguments.length} 字符)`);
            return parsed;
        }
    }

    if (first.name === 'direct' && !first.closing && !first.selfClosing) {
        if (tags.some((tag, index) => index > 0 && (tag.name === 'direct' || tag.name === 'invoke' || tag.name === 'tool_calls'))) return null;
        const parsed = parseDsmlInvoke(getMarkupAttribute(first.attrs, 'name'), scope.substring(first.end));
        if (parsed) {
            console.log(`[parseToolCall] 成功 dsml-direct: ${parsed.name} (args=${parsed.arguments.length} 字符)`);
            return parsed;
        }
    }
    return null;
}

function looksLikeToolCallMarkup(rawText) {
    // 外来代码围栏里的示例是文档, 不是损坏的调用。
    const text = stripForeignCodeFences(rawText);
    return /TOOL_CALL:\s*[\w-]+|<\s*tool_call\b|[|｜]+\s*DSML\s*[|｜]+|[<＜]\s*\/?\s*(?:DSML)?(?:[\w.-]+:)?(?:tool[\s_-]*calls|function[\s_-]*calls|invoke)\b|["'](?:tool_call|tool_calls|function_call)["']\s*:/i.test(String(text || ''));
}

// 围栏以与开围栏相同数量的反引号闭合, 因此
// ````markdown 代码块可以引用 ```json 示例而不暴露它。
const CODE_FENCE_RE = /(`{3,})([\w+.-]*)[^\S\r\n]*\r?\n?([\s\S]*?)\1(?!`)/;

function isJsonFenceLanguage(language) {
    return !language || /^(?:json[c5]?|tool_?calls?|tool|text|plaintext|txt)$/i.test(language);
}

function stripForeignCodeFences(text) {
    return String(text || '').replace(new RegExp(CODE_FENCE_RE.source, 'g'), (whole, ticks, language) => (isJsonFenceLanguage(language) ? whole : '\n'));
}

function parseToolCall(text) {
    if (!text || typeof text !== 'string') return null;
    if (text.length > MAX_TOOL_MARKUP_CHARS) {
        console.log(`[parseToolCall] 拒绝过大的工具标记候选 (${text.length} 字符)`);
        return null;
    }

    // 其他语言的代码块 (```csharp, ```javascript, ```xml ...)
    // 是源代码。其中的工具调用示例绝不能执行, 因此
    // 除 JSON 围栏那次搜索外, 所有搜索都在去掉它们的文本上运行。
    const scanText = stripForeignCodeFences(text);

    if (/[|｜]+\s*DSML\s*[|｜]+|[<＜]\s*\/?\s*(?:DSML)?(?:[\w.-]+:)?(?:tool[\s_-]*calls|function[\s_-]*calls|invoke)\b/i.test(scanText)) {
        const dsml = parseDsmlToolCall(scanText);
        if (dsml) return dsml;
        console.log('[parseToolCall] 找到工具标记, 但包装标签/invoke 不完整或格式错误');
        return null;
    }

    // 某些智能体提示词使用的类 XML 包装标签。
    const xmlMatch = scanText.match(/<tool_call[^>]*>([\s\S]*?)<\/tool_call>/i);
    if (xmlMatch) {
        const inner = xmlMatch[1].trim();
        let tc = parseJsonToolCandidate(inner, 'xml', { allowBare: true });
        if (!tc) {
            // 容忍包装标签内 JSON 周围的杂散文本。
            const objectStart = inner.indexOf('{');
            const object = objectStart === -1 ? null : extractBalancedJsonAt(inner, objectStart);
            if (object && object !== inner) tc = parseJsonToolCandidate(object, 'xml-object', { allowBare: true });
        }
        if (tc) return tc;
    }

    // 带围栏的 JSON 代码块 (无标签或带 json 标签)。
    const fenceRe = new RegExp(CODE_FENCE_RE.source, 'g');
    let fence;
    while ((fence = fenceRe.exec(text)) !== null) {
        if (!isJsonFenceLanguage(fence[2])) continue;
        const body = fence[3].trim();
        if (!body.startsWith('{')) continue;
        const tc = parseJsonToolCandidate(body, 'fenced');
        if (tc) return tc;
    }

    // 旧版 TOOL_CALL: 名称 + 其后第一个平衡的 JSON 对象。
    const match = scanText.match(/TOOL_CALL:\s*([\w-]+)\s*/i);
    if (match) {
        const name = match[1];
        const afterMatch = scanText.substring(match.index + match[0].length);
        const braceIdx = afterMatch.indexOf('{');
        if (braceIdx !== -1) {
            const rawJson = extractBalancedJsonAt(afterMatch, braceIdx);
            if (rawJson) {
                try {
                    const args = parseJsonLenient(rawJson);
                    const tc = buildToolCall(name, args);
                    if (tc) {
                        console.log(`[parseToolCall] 成功 旧版: ${name} (args=${rawJson.length} 字符)`);
                        return tc;
                    }
                } catch (e) {
                    console.log(`[parseToolCall] 旧版 JSON.parse 失败: ${e.message.substring(0,100)}`);
                }
            } else {
                console.log(`[parseToolCall] TOOL_CALL:${name} 已找到, 但 JSON 花括号不平衡`);
            }
        } else {
            console.log(`[parseToolCall] TOOL_CALL:${name} 已找到, 但其后没有 {`);
        }
    }

    // 每个顶层平衡对象只扫描一次 (线性时间)。只有显式的
    // 顶层工具调用信封可执行; 裸 {name, arguments}
    // 示例和嵌套在其他 JSON 内的信封不可执行。
    for (const rawJson of extractBalancedJsonObjects(scanText, MAX_TOOL_JSON_CANDIDATES, object => TOOL_ENVELOPE_KEY_RE.test(object))) {
        const tc = parseJsonToolCandidate(rawJson, 'inline');
        if (tc) return tc;
    }

    console.log(`[parseToolCall] 未匹配到工具调用, 文本长度 ${text.length} 字符`);
    return null;
}

// wuxigpt 宽松兜底：网页模型常把工具调用 JSON 混在说明文字里，
// 严格版 parseReply 只认「整条回复恰好是 JSON」会漏掉这些。
// 这里复用顶层信封扫描（外语围栏已剔除，文档示例不执行），
// 并按本轮 policy 的 schema 逐个校验，通过才采纳。
function extractInlineToolCalls(text, rules, argsValid) {
    if (!rules.schemas.size) return [];
    const scan = stripForeignCodeFences(String(text || '')).replace(/[“”＂]/g, '"').replace(/[‘’＇]/g, "'");
    // 讲解/文档语境里的信封是示例，绝不执行；只有当回复看起来是
    // 模型本意要调用工具（JSON 前后只有普通过渡语）时才抽取。
    if (/\b(?:for example|e\.?g\.|example[:：])|示例|例如|比如|举例/i.test(scan)) return [];
    const calls = [];
    for (const rawJson of extractBalancedJsonObjects(scan, MAX_TOOL_JSON_CANDIDATES, o => TOOL_ENVELOPE_KEY_RE.test(o))) {
        let obj;
        try {
            obj = parseJsonLenient(rawJson);
        } catch {
            // 弯引号/内嵌直引号/原始换行宽松修复后重试。
            const norm = repairLooseQuotes(rawJson);
            if (norm === rawJson) continue;
            try { obj = parseJsonLenient(norm); } catch { continue; }
        }
        const singles = Array.isArray(obj.tool_calls)
            ? obj.tool_calls.map(item => coerceToolCallObject({ tool_call: item }))
            : [coerceToolCallObject(obj)];
        for (const tc of singles) {
            if (!tc || !rules.schemas.has(tc.name)) continue;
            let args;
            try { args = JSON.parse(tc.arguments); } catch { continue; }
            if (!argsValid(args, rules.schemas.get(tc.name))) continue;
            calls.push(tc);
            if (!rules.parallel || calls.length >= 32) return calls;
        }
    }
    return calls;
}

/**
 * 从文本中剥离代理字符和其他有问题的 Unicode,
 * 以免网关发送到 Telegram 时 httpx/urlencode 崩溃。
 */
function sanitizeContent(text) {
    // 只有孤立 (未配对) 代理字符无效。有效配对是表情符号和
    // 其他星平面字符, 必须保留。
    return String(text || '').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');
}

function estimateTokens(text) {
    return text ? Math.ceil(String(text).length / 4) : 0;
}

function buildUsage(prompt, content, reasoningContent = '') {
    const promptTokens = estimateTokens(prompt);
    const contentTokens = estimateTokens(content);
    const reasoningTokens = estimateTokens(reasoningContent);
    const completionTokens = contentTokens + reasoningTokens;
    return {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
        completion_tokens_details: {
            reasoning_tokens: reasoningTokens
        }
    };
}

function buildToolCallResponse(toolCall, model = 'deepseek-default', prompt = '', reasoningContent = '') {
    const calls = Array.isArray(toolCall) ? toolCall : [toolCall];
    const message = {
        role: 'assistant',
        content: null,
        tool_calls: calls.map(call => ({
            id: 'call_' + crypto.randomUUID(),
            type: 'function',
            function: { name: call.name, arguments: call.arguments }
        }))
    };
    // 不要把推理内容附加到工具调用轮次。某些智能体客户端把任何
    // 推理/文本载荷都当作最终助手回答, 并停止其工具循环。
    return {
        id: 'ds-' + Date.now(),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{
            index: 0,
            message,
            finish_reason: 'tool_calls'
        }],
        usage: buildUsage(prompt, '', reasoningContent),
        watermark: FORGETMEAI_WATERMARK
    };
}

function buildTextResponse(content, prompt, model = 'deepseek-default', reasoningContent = '', finishReason = null) {
    const message = { role: 'assistant', content };
    if (reasoningContent) message.reasoning_content = reasoningContent;
    return {
        id: 'ds-' + Date.now(),
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{
            index: 0,
            message,
            // 暴露截断情况: 'length' 结束原因让感知长度的客户端重新请求,
            // 而不是把被截断的回答悄悄当作正常结束。
            finish_reason: finishReason === 'length' ? 'length' : 'stop'
        }],
        usage: buildUsage(prompt, content, reasoningContent),
        watermark: FORGETMEAI_WATERMARK
    };
}

// 图片和文件不会上传到 DeepSeek。保留一个简短标记, 让
// 模型知道有附件, 但绝不内联 base64 载荷: 一张
// 截图否则就会撑爆提示词预算。
function describeAttachment(kind, reference) {
    const value = typeof reference === 'string' ? reference.trim() : '';
    if (!value || value.startsWith('data:') || value.length > 512 || !/^(?:https?:\/\/|[\w.-]+$)/i.test(value)) {
        return `[${kind} attached; not visible through this proxy]`;
    }
    return `[${kind}: ${value}]`;
}

const decodedImageCache = new WeakMap();

// 内容部件的内联图片 (OpenAI image_url / Responses input_image
// 数据 URL, Anthropic base64 来源), 形式为 { mime, data, hash, filename }, 或
// 对远程 URL 和任何不可用的图片为 null。
function decodeImagePart(part) {
    if (!part || typeof part !== 'object') return null;
    if (decodedImageCache.has(part)) return decodedImageCache.get(part);
    let mime = '';
    let base64 = '';
    if (part.type === 'image' && part.source?.type === 'base64') {
        mime = String(part.source.media_type || '');
        base64 = String(part.source.data || '');
    } else if (part.type === 'image_url' || part.type === 'input_image') {
        const url = part.image_url?.url ?? part.image_url ?? part.url;
        const match = typeof url === 'string' ? url.match(/^data:([\w.+-]+\/[\w.+-]+)?((?:;[^;,]*)*),([\s\S]*)$/) : null;
        if (match && /;base64/i.test(match[2])) {
            mime = match[1] || 'image/png';
            base64 = match[3];
        }
    }
    let image = null;
    // DeepSeek 图像理解接受的格式; 其他任何格式 (SVG, ...)
    // 保留为文本标记, 而不是让整个请求失败。
    if (/^image\/(?:png|jpe?g|webp|gif)$/i.test(mime) && base64) {
        const data = Buffer.from(base64.replace(/\s+/g, ''), 'base64');
        if (data.length > 0 && data.length <= MAX_IMAGE_BYTES) {
            const hash = crypto.createHash('sha256').update(data).digest('hex').substring(0, 12);
            const extension = (mime.split('/')[1] || 'png').replace(/[^\w]/g, '').substring(0, 8) || 'png';
            image = { mime, data, hash, filename: `image-${hash}.${extension}` };
        }
    }
    decodedImageCache.set(part, image);
    return image;
}

function hasInlineImageData(part) {
    if (part.type === 'image') return part.source?.type === 'base64';
    const url = part.image_url?.url ?? part.image_url ?? part.url;
    return typeof url === 'string' && /^data:/i.test(url);
}

function describeImagePart(part) {
    // 没有上传就没有可解码的内容: 内联数据变成标记。
    if (!IMAGE_UPLOAD_ENABLED && hasInlineImageData(part)) return '[Image attached; not visible through this proxy]';
    const image = decodeImagePart(part);
    // 标记只取决于图片本身, 因此消息指纹
    // 在各轮之间保持稳定。
    if (image) return IMAGE_UPLOAD_ENABLED ? `[Image ${image.hash} attached]` : '[Image attached; not visible through this proxy]';
    return describeAttachment('Image', part.image_url?.url ?? part.image_url ?? part.url ?? part.source?.url ?? part.source?.data);
}

// 给定消息的内联图片, 按顺序排列 (包括 Anthropic 工具结果
// 中的图片), 去重后保留最近的 `limit` 张。
function collectImages(messages, limit = MAX_IMAGES_PER_REQUEST) {
    const images = [];
    const seen = new Set();
    const visit = (content) => {
        if (!Array.isArray(content)) return;
        for (const part of content) {
            if (!part || typeof part !== 'object') continue;
            if (part.type === 'tool_result') { visit(part.content); continue; }
            const image = decodeImagePart(part);
            if (!image) continue;
            // 重复图片按其最新位置计数。
            if (seen.has(image.hash)) images.splice(images.findIndex(item => item.hash === image.hash), 1);
            seen.add(image.hash);
            images.push(image);
        }
    };
    for (const msg of messages || []) {
        if (msg && !isSystemRole(msg.role)) visit(msg.content);
    }
    return images.slice(-limit);
}

function normalizeMessageContent(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(part => {
            if (typeof part === 'string') return part;
            if (!part || typeof part !== 'object') return '';
            if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return part.text || '';
            if (part.type === 'tool_result') return `[Tool Result ${part.tool_use_id || ''}]\n${normalizeMessageContent(part.content)}`;
            // 较早的推理块 (Anthropic thinking, Responses reasoning)
            // 携带签名/加密载荷, 而不是对话文本。
            if (part.type === 'thinking' || part.type === 'redacted_thinking' || part.type === 'reasoning') return '';
            if (part.type === 'image_url' || part.type === 'input_image' || part.type === 'image') {
                return describeImagePart(part);
            }
            if (part.type === 'file' || part.type === 'input_file' || part.type === 'document') {
                return describeAttachment('File', part.file?.filename ?? part.filename ?? part.title ?? part.file_url ?? part.source?.url ?? part.source?.data);
            }
            if (typeof part.text === 'string') return part.text;
            if (part.content !== undefined) return normalizeMessageContent(part.content);
            return JSON.stringify(part);
        }).filter(Boolean).join('\n');
    }
    return String(content);
}

function normalizeAnthropicTools(tools = []) {
    return (tools || []).map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || '',
            parameters: tool.input_schema || tool.parameters || { type: 'object', properties: {} }
        }
    })).filter(tool => tool.function.name);
}

function normalizeResponsesTools(tools = []) {
    return (tools || []).map(tool => {
        if (tool.type === 'function' && tool.function) return tool;
        if (tool.type === 'function' && tool.name) {
            return { type: 'function', function: { name: tool.name, description: tool.description || '', parameters: tool.parameters || { type: 'object', properties: {} } } };
        }
        return null;
    }).filter(Boolean);
}

function normalizeResponsesInput(input) {
    if (typeof input === 'string') return [{ role: 'user', content: input }];
    if (!Array.isArray(input)) return [];
    const messages = [];
    for (const item of input) {
        if (!item || typeof item !== 'object') continue;
        // 内容部件保持原始形式 (包括图片); 格式化时再规范化。
        if (item.type === 'message') {
            messages.push({ role: item.role || 'user', content: item.content });
        } else if (item.role) {
            messages.push({ role: item.role, content: item.content });
        } else if (item.type === 'function_call') {
            // 助手较早的工具请求。没有它, 后续的
            // function_call_output 在提示词中就没有可见的起因。
            messages.push({ role: 'assistant', content: null, tool_calls: [{
                id: item.call_id || item.id,
                type: 'function',
                function: { name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}) },
            }] });
        } else if (item.type === 'function_call_output') {
            messages.push({ role: 'tool', tool_call_id: item.call_id, content: item.output });
        } else if (item.type === 'input_text') {
            messages.push({ role: 'user', content: item.text || '' });
        }
    }
    return messages;
}

function normalizeApiParams(params, apiMode) {
    if (apiMode === 'anthropic') {
        const messages = [];
        if (params.system) messages.push({ role: 'system', content: normalizeMessageContent(params.system) });
        for (const msg of params.messages || []) {
            if (msg.role === 'assistant' && Array.isArray(msg.content)) {
                const toolUses = msg.content.filter(part => part && part.type === 'tool_use');
                const text = normalizeMessageContent(msg.content.filter(part => !part || part.type !== 'tool_use'));
                if (text) messages.push({ role: 'assistant', content: text });
                for (const tu of toolUses) {
                    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: tu.id, type: 'function', function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) } }] });
                }
            } else if (msg.role === 'user' && Array.isArray(msg.content) && msg.content.some(part => part && part.type === 'tool_result')) {
                for (const part of msg.content) {
                    if (part && part.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: part.tool_use_id, content: part.content });
                    else messages.push({ role: 'user', content: [part] });
                }
            } else {
                messages.push({ role: msg.role || 'user', content: msg.content });
            }
        }
        return {
            ...params,
            model: params.model || 'deepseek-chat',
            messages,
            tools: normalizeAnthropicTools(params.tools || []),
            stream: params.stream === true,
            user: params.metadata?.user_id || params.user,
        };
    }
    if (apiMode === 'responses') {
        const messages = normalizeResponsesInput(params.input);
        if (params.instructions) messages.unshift({ role: 'system', content: params.instructions });
        return {
            ...params,
            model: params.model || 'deepseek-chat',
            messages,
            tools: normalizeResponsesTools(params.tools || []),
            stream: params.stream === true,
            user: params.user,
        };
    }
    return params;
}

function safeJsonParseObject(text, fallback = {}) {
    try {
        const parsed = JSON.parse(text || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
    } catch (e) {
        return fallback;
    }
}

function toAnthropicResponse(openaiResp) {
    const choice = openaiResp.choices[0];
    const msg = choice.message || {};
    const hasToolCalls = msg.tool_calls && msg.tool_calls.length > 0;
    const content = [];
    if (hasToolCalls) {
        for (const tc of msg.tool_calls) {
            content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: safeJsonParseObject(tc.function.arguments) });
        }
    } else {
        content.push({ type: 'text', text: msg.content || '' });
    }
    const response = {
        id: 'msg_' + openaiResp.id,
        type: 'message',
        role: 'assistant',
        model: openaiResp.model,
        content,
        stop_reason: choice.finish_reason === 'tool_calls' ? 'tool_use' : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn'),
        stop_sequence: null,
        usage: {
            input_tokens: openaiResp.usage?.prompt_tokens || 0,
            output_tokens: openaiResp.usage?.completion_tokens || 0,
        },
        watermark: FORGETMEAI_WATERMARK,
    };
    if (!hasToolCalls && msg.reasoning_content) response.reasoning_content = msg.reasoning_content;
    return response;
}

// 按码点把文本拆成流式增量。按 UTF-16 单元切割会
// 把表情符号拆成孤立代理字符, 而严格的 UTF-8 客户端 (Python
// httpx, Telegram 网关) 会拒绝。
function chunkText(text, size) {
    return String(text || '').match(new RegExp(`[\\s\\S]{1,${size}}`, 'gu')) || [];
}

function toResponsesResponse(openaiResp, ids = {}) {
    const choice = openaiResp.choices[0];
    const msg = choice.message || {};
    const hasToolCalls = msg.tool_calls && msg.tool_calls.length > 0;
    const output = [];
    if (!hasToolCalls && msg.reasoning_content) {
        output.push({ id: ids.reasoning || 'rs_' + Date.now(), type: 'reasoning', summary: [{ type: 'summary_text', text: msg.reasoning_content }], status: 'completed' });
    }
    if (hasToolCalls) {
        for (const tc of msg.tool_calls) {
            output.push({ type: 'function_call', status: 'completed', id: 'fc_' + tc.id, call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || '{}' });
        }
    } else {
        output.push({ id: ids.message || 'msg_' + Date.now(), type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: msg.content || '', annotations: [] }] });
    }
    return {
        id: ids.response || openaiResp.id.replace(/^ds-/, 'resp_'),
        object: 'response',
        created_at: openaiResp.created,
        status: 'completed',
        model: openaiResp.model,
        output,
        output_text: msg.content || '',
        usage: {
            input_tokens: openaiResp.usage?.prompt_tokens || 0,
            output_tokens: openaiResp.usage?.completion_tokens || 0,
            total_tokens: openaiResp.usage?.total_tokens || 0,
            output_tokens_details: { reasoning_tokens: openaiResp.usage?.completion_tokens_details?.reasoning_tokens || 0 },
        },
        watermark: FORGETMEAI_WATERMARK,
    };
}

function sendJsonError(res, status, message, type, extra = {}, headers = {}) {
    if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify({ error: { message, type, ...extra } }));
}

function sendCompletion(res, apiMode, stream, openaiResponse) {
    if (stream) {
        if (apiMode === 'anthropic') sendAnthropicStream(res, openaiResponse);
        else if (apiMode === 'responses') sendResponsesStream(res, openaiResponse);
        else sendOpenAIStream(res, openaiResponse);
        return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (apiMode === 'anthropic') res.end(JSON.stringify(toAnthropicResponse(openaiResponse)));
    else if (apiMode === 'responses') res.end(JSON.stringify(toResponsesResponse(openaiResponse)));
    else res.end(JSON.stringify(openaiResponse));
}

function writeSse(res, event, data) {
    if (event) res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
}

const SSE_HEADERS = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' };

function anthropicErrorType(type, status) {
    if (status === 429 || /rate/i.test(String(type))) return 'rate_limit_error';
    if (status === 401 || status === 403) return 'authentication_error';
    if (status === 400 || status === 413) return 'invalid_request_error';
    if (status === 503) return 'overloaded_error';
    return 'api_error';
}

// 以客户端协议写出一次流式补全 (OpenAI 聊天
// 分块, Anthropic 消息事件或 Responses 事件)。
//
// 实时用法: source('reasoning' | 'content') 返回一个函数, 它接收一次
// DeepSeek 调用的累积文本, 只转发新部分, 因此
// 客户端能在 DeepSeek 还在写时就看到回答。finish() 随后
// 发出尚未流式输出的内容 (或在什么都没输出时发出整个回答),
// 并关闭流; fail() 报告错误, 在尚未发送任何
// 字节时以 HTTP 状态报告, 之后以流内错误事件报告。响应头是
// 惰性发送的, 在第一个增量或 keepAlive() 时发送, 因此快速失败能保留其
// 真实状态码。
function createStreamWriter(res, apiMode, { model = 'deepseek-chat', promptTokens = 0, id = 'ds-' + Date.now(), created = Math.floor(Date.now() / 1000) } = {}) {
    const state = { started: false, ended: false, lastWriteAt: 0, reasoning: '', content: '', section: null, reasoningSource: null, pendingWhitespace: '', sources: 0 };
    const itemIds = { response: id.replace(/^ds-/, 'resp_'), reasoning: `rs_${id}`, message: `msg_${id}` };
    let roleSent = false;
    let blockIndex = -1;
    let outputIndex = -1;

    const sse = (event, data) => { writeSse(res, event, data); state.lastWriteAt = Date.now(); };
    const chunk = (delta, finishReason = null) => sse(null, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] });
    const responseSkeleton = () => ({ id: itemIds.response, object: 'response', created_at: created, status: 'in_progress', model, output: [], watermark: FORGETMEAI_WATERMARK });

    function start() {
        if (state.started) return;
        state.started = true;
        res.writeHead(200, SSE_HEADERS);
        state.lastWriteAt = Date.now();
        if (apiMode === 'anthropic') {
            sse('message_start', { type: 'message_start', message: { id: 'msg_' + id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: promptTokens, output_tokens: 0 }, watermark: FORGETMEAI_WATERMARK } });
        } else if (apiMode === 'responses') {
            sse('response.created', { type: 'response.created', response: responseSkeleton() });
            sse('response.in_progress', { type: 'response.in_progress', response: responseSkeleton() });
        }
    }

    // 第一个 OpenAI 分块宣告角色, 与 OpenAI 流的做法一致。
    function openaiRole(toolTurn) {
        if (roleSent) return;
        roleSent = true;
        chunk({ role: 'assistant', content: toolTurn ? null : '' });
    }

    function openSection(kind) {
        if (state.section === kind) return;
        closeSection();
        state.section = kind;
        if (apiMode === 'openai') {
            openaiRole(false);
        } else if (apiMode === 'anthropic') {
            blockIndex++;
            sse('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } });
            if (kind === 'reasoning') sse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: '[reasoning]\n' } });
        } else {
            outputIndex++;
            if (kind === 'reasoning') {
                sse('response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { id: itemIds.reasoning, type: 'reasoning', summary: [], status: 'in_progress' } });
                sse('response.reasoning_summary_part.added', { type: 'response.reasoning_summary_part.added', item_id: itemIds.reasoning, output_index: outputIndex, summary_index: 0, part: { type: 'summary_text', text: '' } });
            } else {
                sse('response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { id: itemIds.message, type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
                sse('response.content_part.added', { type: 'response.content_part.added', item_id: itemIds.message, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
            }
        }
    }

    function closeSection() {
        const kind = state.section;
        if (!kind) return;
        state.section = null;
        if (apiMode === 'openai') return;
        if (apiMode === 'anthropic') {
            if (kind === 'reasoning') sse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: '\n[/reasoning]\n' } });
            sse('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            return;
        }
        if (kind === 'reasoning') {
            const part = { type: 'summary_text', text: state.reasoning };
            sse('response.reasoning_summary_text.done', { type: 'response.reasoning_summary_text.done', item_id: itemIds.reasoning, output_index: outputIndex, summary_index: 0, text: state.reasoning });
            sse('response.reasoning_summary_part.done', { type: 'response.reasoning_summary_part.done', item_id: itemIds.reasoning, output_index: outputIndex, summary_index: 0, part });
            sse('response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item: { id: itemIds.reasoning, type: 'reasoning', summary: [part], status: 'completed' } });
        } else {
            const part = { type: 'output_text', text: state.content, annotations: [] };
            sse('response.output_text.done', { type: 'response.output_text.done', item_id: itemIds.message, output_index: outputIndex, content_index: 0, text: state.content });
            sse('response.content_part.done', { type: 'response.content_part.done', item_id: itemIds.message, output_index: outputIndex, content_index: 0, part });
            sse('response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item: { id: itemIds.message, type: 'message', role: 'assistant', status: 'completed', content: [part] } });
        }
    }

    function emit(kind, text) {
        if (!text) return;
        start();
        openSection(kind);
        for (const piece of chunkText(text, apiMode === 'openai' ? 50 : 80)) {
            if (apiMode === 'openai') chunk(kind === 'reasoning' ? { reasoning_content: piece } : { content: piece });
            else if (apiMode === 'anthropic') sse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: piece } });
            else if (kind === 'reasoning') sse('response.reasoning_summary_text.delta', { type: 'response.reasoning_summary_text.delta', item_id: itemIds.reasoning, output_index: outputIndex, summary_index: 0, delta: piece });
            else sse('response.output_text.delta', { type: 'response.output_text.delta', item_id: itemIds.message, output_index: outputIndex, content_index: 0, delta: piece });
        }
        state[kind] += text;
    }

    function pushReasoning(text, sourceId = null) {
        // 推理内容应位于回答之前, 且来自一次 DeepSeek
        // 调用; 重试和续写的推理内容不流式输出。
        if (state.ended || state.content || state.section === 'content') return;
        if (sourceId !== null) {
            if (state.reasoningSource !== null && state.reasoningSource !== sourceId) return;
            if (text) state.reasoningSource = sourceId;
        }
        emit('reasoning', text);
    }

    function pushContent(text) {
        if (state.ended) return;
        // 不要以开头的空白开启回答: 全空白的
        // 回答算作空回答, 会被重试。
        if (!state.content) {
            const combined = state.pendingWhitespace + text;
            if (!combined.trim()) { state.pendingWhitespace = combined; return; }
            state.pendingWhitespace = '';
            text = combined;
        }
        emit('content', text);
    }

    return {
        get started() { return state.started; },
        get lastWriteAt() { return state.lastWriteAt; },
        get streamedContent() { return state.content; },
        source(kind) {
            const sourceId = ++state.sources;
            // 从较早的 (空的, 已重试的) 调用中扣留的空白,
            // 不得加到本次调用回答的前面。
            if (kind === 'content' && !state.content) state.pendingWhitespace = '';
            let consumed = 0;
            let carry = '';
            return (cumulative) => {
                const raw = String(cumulative || '');
                if (raw.length <= consumed) return;
                let piece = carry + raw.slice(consumed);
                consumed = raw.length;
                carry = '';
                // 保留尾部的高代理字符, 直到其配对字符到达。
                if (/[\ud800-\udbff]$/.test(piece)) { carry = piece.slice(-1); piece = piece.slice(0, -1); }
                piece = sanitizeContent(piece);
                if (kind === 'reasoning') pushReasoning(piece, sourceId);
                else pushContent(piece);
            };
        },
        keepAlive() {
            if (state.ended) return;
            start();
            res.write(': keep-alive\n\n');
            state.lastWriteAt = Date.now();
        },
        finish(openaiResp) {
            if (state.ended) return;
            const choice = openaiResp.choices[0];
            const msg = choice.message || {};
            const toolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 ? msg.tool_calls : null;
            const usage = { input_tokens: openaiResp.usage?.prompt_tokens || 0, output_tokens: openaiResp.usage?.completion_tokens || 0 };
            start();
            if (toolCalls) {
                // 智能体客户端期望工具轮次只包含工具
                // 调用: 没有可能被读作最终回答的推理或文本。
                closeSection();
                if (apiMode === 'openai') {
                    openaiRole(true);
                    // 流式工具调用增量必须携带其位置:
                    // SDK 按 `index` 累积参数。
                    chunk({ tool_calls: toolCalls.map((tc, index) => ({ index, ...tc })) });
                    chunk({}, 'tool_calls');
                } else if (apiMode === 'anthropic') {
                    for (const tc of toolCalls) {
                        blockIndex++;
                        sse('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'tool_use', id: tc.id, name: tc.function.name, input: {} } });
                        sse('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'input_json_delta', partial_json: tc.function.arguments || '{}' } });
                        sse('content_block_stop', { type: 'content_block_stop', index: blockIndex });
                    }
                    sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage });
                } else {
                    for (const tc of toolCalls) {
                        outputIndex++;
                        const item = { type: 'function_call', id: 'fc_' + tc.id, call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments || '{}', status: 'completed' };
                        sse('response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { ...item, arguments: '', status: 'in_progress' } });
                        sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: outputIndex, item_id: item.id, delta: item.arguments });
                        sse('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', output_index: outputIndex, item_id: item.id, arguments: item.arguments });
                        sse('response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item });
                    }
                }
            } else {
                const reasoning = String(msg.reasoning_content || '');
                if (reasoning && !state.content && reasoning.startsWith(state.reasoning)) pushReasoning(reasoning.slice(state.reasoning.length));
                const content = String(msg.content || '');
                let rest = content;
                if (state.content) {
                    if (content.startsWith(state.content)) {
                        rest = content.slice(state.content.length);
                    } else {
                        let common = 0;
                        while (common < state.content.length && content[common] === state.content[common]) common++;
                        console.log(`[stream] 最终回答与流式文本出现分歧, 分歧点在 ${common} 字符处`);
                        rest = content.slice(common);
                    }
                }
                start();
                openSection('content');
                if (rest) emit('content', rest);
                closeSection();
                if (apiMode === 'openai') {
                    chunk({}, choice.finish_reason === 'length' ? 'length' : 'stop');
                } else if (apiMode === 'anthropic') {
                    sse('message_delta', { type: 'message_delta', delta: { stop_reason: choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null }, usage });
                }
            }
            if (apiMode === 'anthropic') {
                sse('message_stop', { type: 'message_stop' });
            } else if (apiMode === 'responses') {
                // 精确描述已流式输出的条目。
                const streamed = toolCalls ? openaiResp : {
                    ...openaiResp,
                    choices: [{ ...choice, message: { ...msg, reasoning_content: state.reasoning || undefined, content: state.content } }],
                };
                sse('response.completed', { type: 'response.completed', response: toResponsesResponse(streamed, itemIds) });
                res.write('data: [DONE]\n\n');
            } else {
                res.write('data: [DONE]\n\n');
            }
            state.ended = true;
            res.end();
        },
        fail(status, error, headers = {}) {
            if (state.ended) return;
            state.ended = true;
            if (!state.started) {
                if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
                res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
                res.end(JSON.stringify({ error }));
                return;
            }
            const message = error?.message || 'DeepSeek 请求失败';
            if (apiMode === 'anthropic') {
                writeSse(res, 'error', { type: 'error', error: { type: anthropicErrorType(error?.type, status), message } });
            } else if (apiMode === 'responses') {
                writeSse(res, 'error', { type: 'error', code: error?.type || 'server_error', message, param: null, error: { ...error, status } });
            } else {
                writeSse(res, null, { error: { ...error, code: status } });
                res.write('data: [DONE]\n\n');
            }
            res.end();
        },
    };
}

function sendStreamedCompletion(res, apiMode, openaiResp) {
    createStreamWriter(res, apiMode, { model: openaiResp.model, promptTokens: openaiResp.usage?.prompt_tokens || 0, id: openaiResp.id, created: openaiResp.created }).finish(openaiResp);
}

function sendAnthropicStream(res, openaiResp) { sendStreamedCompletion(res, 'anthropic', openaiResp); }
function sendResponsesStream(res, openaiResp) { sendStreamedCompletion(res, 'responses', openaiResp); }
function sendOpenAIStream(res, openaiResp) { sendStreamedCompletion(res, 'openai', openaiResp); }

function storeHistory(session, prompt, content, toolCall) {
    const assistantResponse = toolCall
        ? toolCallAsPromptText({ function: toolCall })
        : content;
    // 保存提示词最后 500 个字符用作历史上下文
    const shortPrompt = prompt.length > 500 ? '...' + prompt.substring(prompt.length - 500) : prompt;
    // 一个巨大的回答不得把每个较早轮次都挤出有界的
    // 恢复历史 (或导致整个历史因过长被丢弃)。
    const shortAnswer = truncatePromptMiddle(assistantResponse, MAX_HISTORY_ENTRY_CHARS, 0.6);
    session.history.push({ user: shortPrompt, assistant: shortAnswer });
    while (session.history.length > MAX_HISTORY_LENGTH) session.history.shift();
    let historyChars = session.history.reduce((sum, e) => sum + e.user.length + e.assistant.length, 0);
    while (historyChars > MAX_HISTORY_CHARS && session.history.length > 1) {
        const removed = session.history.shift();
        historyChars -= removed.user.length + removed.assistant.length;
    }
}

// 提取本轮产生的截图的 MEDIA: 路径, 以便
// Hermes/Telegram 网关投递该文件。只扫描最新
// 用户消息以来的消息; 较早的截图已随较早的
// 回答投递。只有文件确实存在时才附加路径 (DeepSeek
// 会幻觉出路径)。
function extractScreenshotPaths(messages) {
    const paths = [];
    const list = Array.isArray(messages) ? messages : [];
    let start = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]?.role === 'user') { start = i; break; }
    }
    const addPath = (filePath) => {
        const tag = `MEDIA:${filePath}`;
        if (paths.includes(tag)) return;
        try {
            if (fs.statSync(filePath).isFile()) paths.push(tag);
        } catch (e) { /* 缺失或不可读: 跳过 */ }
    };
    for (const msg of list.slice(start)) {
        if (!msg) continue;
        const content = normalizeMessageContent(msg.content);
        if (!content) continue;
        if (msg.role === 'tool') {
            // screenshot_path/path 字段直接来自 browser_vision。
            // JSON 中的 Windows 路径会转义反斜杠，须先解析再判断。
            try {
                const payload = JSON.parse(content);
                const imagePath = payload?.screenshot_path ?? payload?.path;
                if (typeof imagePath === 'string' && /\.(?:png|jpg|jpeg|webp|gif)$/i.test(imagePath) &&
                    path.isAbsolute(imagePath)) addPath(imagePath);
            } catch (e) {
                const pngMatch = content.match(/["'](screenshot_path|path)["']\s*:\s*["']([^"']+\.(?:png|jpg|jpeg|webp|gif))["']/i);
                if (pngMatch && path.isAbsolute(pngMatch[2])) addPath(pngMatch[2]);
            }
            for (const tag of content.match(/MEDIA:(\S+)/g) || []) addPath(tag.replace(/^MEDIA:/, ''));
        }
        if (msg.role === 'user' || msg.role === 'assistant') {
            const pathRegex = /(\/[^\s<>"']+\.(?:png|jpg|jpeg|webp|gif))/gi;
            let match;
            while ((match = pathRegex.exec(content)) !== null) addPath(match[1]);
        }
    }
    return paths;
}

const PROMPT_COMPACTION_MARKER = '\n\n[Earlier context compacted by FreeDeepseekAPI]\n\n';

function truncatePromptMiddle(text, maxChars, headRatio = 0.35) {
    const value = String(text || '');
    if (value.length <= maxChars) return value;
    if (maxChars <= 0) return '';
    if (maxChars <= PROMPT_COMPACTION_MARKER.length) return value.substring(value.length - maxChars);
    const payloadChars = maxChars - PROMPT_COMPACTION_MARKER.length;
    const headChars = Math.max(0, Math.min(payloadChars, Math.floor(payloadChars * headRatio)));
    const tailChars = payloadChars - headChars;
    return value.substring(0, headChars) + PROMPT_COMPACTION_MARKER + value.substring(value.length - tailChars);
}

// 客户端在重放较早的助手轮次时发送自己的历史。
// 只有新输入的请求 (一条用户消息, 或仅针对
// 上一个回答的工具结果) 依赖代理的远程聊天和本地历史。
function hasExplicitConversationHistory(messages) {
    return (messages || []).some(msg => msg && msg.role === 'assistant');
}

function buildRecoveryHistoryPrefix(history) {
    if (!Array.isArray(history) || history.length === 0) return '';
    let prefix = '[Previous conversation]\n';
    for (const exchange of history) {
        prefix += `User: ${String(exchange?.user || '')}\nAssistant: ${String(exchange?.assistant || '')}\n\n`;
    }
    return prefix + '[Continue from here]\n\n';
}

function buildBoundedPrompt(systemPrompt, historyPrefix, conversationPrompt, maxChars = MAX_UPSTREAM_PROMPT_CHARS) {
    const system = String(systemPrompt || '').trim();
    const history = String(historyPrefix || '');
    const conversation = String(conversationPrompt || '').trim();
    const original = system ? `${system}\n\n${history}${conversation}` : `${history}${conversation}`;
    const safeMax = Math.max(1, Math.floor(Number(maxChars) || MAX_UPSTREAM_PROMPT_CHARS));
    if (original.length <= safeMax) {
        return { prompt: original, compacted: false, historyDropped: false, originalChars: original.length, promptChars: original.length };
    }

    // 服务端历史只是恢复提示。在截断
    // 客户端提供的消息之前先丢弃它, 因为其中可能已包含相同轮次。
    const historyDropped = history.length > 0;
    const currentConversation = conversation;
    const separatorLength = system && currentConversation ? 2 : 0;
    let systemBudget = system ? Math.floor((safeMax - separatorLength) * 0.5) : 0;
    let conversationBudget = Math.max(0, safeMax - separatorLength - systemBudget);

    // 把短的一侧未用完的容量给另一侧。
    if (system.length < systemBudget) {
        systemBudget = system.length;
        conversationBudget = Math.max(0, safeMax - separatorLength - systemBudget);
    } else if (currentConversation.length < conversationBudget) {
        conversationBudget = currentConversation.length;
        systemBudget = Math.max(0, safeMax - separatorLength - conversationBudget);
    }

    // 保留任务/系统指令的开头和最近的
    // 工具循环。注入的工具适配器位于 systemPrompt 的末尾。
    const boundedSystem = truncatePromptMiddle(system, systemBudget, 0.35);
    const boundedConversation = truncatePromptMiddle(currentConversation, conversationBudget, 0.25);
    let bounded = boundedSystem && boundedConversation
        ? `${boundedSystem}\n\n${boundedConversation}`
        : (boundedSystem || boundedConversation);
    if (bounded.length > safeMax) bounded = bounded.substring(0, safeMax);
    return {
        prompt: bounded,
        compacted: true,
        historyDropped,
        originalChars: original.length,
        promptChars: bounded.length,
    };
}

function buildRetryPrompt(systemPrompt, historyPrefix, conversationPrompt, currentPrompt, maxChars) {
    const retryBuild = buildBoundedPrompt(systemPrompt, historyPrefix, conversationPrompt, maxChars);
    const current = String(currentPrompt || '');
    return {
        ...retryBuild,
        compacted: retryBuild.compacted || retryBuild.prompt.length < current.length,
        originalChars: retryBuild.originalChars,
        promptChars: retryBuild.prompt.length,
        previousPromptChars: current.length,
    };
}

function appendPromptInstruction(promptText, instruction, maxChars = MAX_UPSTREAM_PROMPT_CHARS) {
    const suffix = `\n\n${String(instruction || '').trim()}`;
    const baseBudget = Math.max(0, maxChars - suffix.length);
    return truncatePromptMiddle(promptText, baseBudget, 0.35) + suffix;
}

function isContinuationRecoverySafe(previousAccountId, continuationCall) {
    const nextAccountId = continuationCall?.account?.id;
    return !previousAccountId
        || !nextAccountId
        || nextAccountId === previousAccountId
        || continuationCall?.freshSessionReset === true;
}

function isContextTooLongError(error) {
    const message = typeof error === 'string'
        ? error
        : `${error?.content || ''} ${error?.message || ''} ${error?.finish_reason || ''} ${error?.type || ''}`;
    return /(?:content|prompt|context).{0,40}(?:too\s+long|too\s+large|length|limit|maximum)|maximum.{0,30}(?:context|token)|too\s+many\s+tokens|содержани[ея]\s+слишком\s+длин|контекст.{0,30}(?:длин|лимит)|内容.{0,12}(?:过长|太长)|上下文.{0,12}(?:过长|超出)/i.test(message);
}

function normalizeRetryResponse(result) {
    return {
        content: result?.content ? sanitizeContent(result.content) : '',
        reasoningContent: result?.reasoningContent ? sanitizeContent(result.reasoningContent) : '',
        finishReason: result?.finishReason ?? null,
        modelError: result?.modelError || null,
    };
}

function isRateLimitError(error) {
    const message = typeof error === 'string'
        ? error
        : `${error?.content || ''} ${error?.message || ''} ${error?.type || ''}`;
    return /too\s+many\s+(?:messages|requests)|rate[\s_-]?limit|过于频繁|слишком\s+(?:много\s+(?:сообщений|запросов)|частые\s+сообщения)/i.test(message);
}

function classifyRecoveryFailure(modelError, timedOut = false) {
    if (isContextTooLongError(modelError)) return { status: 400, type: 'context_length_exceeded' };
    if (isRateLimitError(modelError)) return { status: 429, type: 'rate_limit_error' };
    if (timedOut) return { status: 504, type: 'request_timeout' };
    return { status: 502, type: modelError?.type || 'empty_response' };
}

function isTimeoutError(error) {
    const name = String(error?.name || '');
    const message = String(error?.message || '');
    return name === 'TimeoutError' || name === 'AbortError' || /(?:timed?\s*out|timeout)/i.test(message);
}

function isSystemRole(role) {
    // OpenAI 较新的 "developer" 角色承载系统指令。
    return role === 'system' || role === 'developer';
}

// 之前的工具请求会以要求模型产出的同一 JSON 信封格式重放，
// 这样对话记录永远不会教它第二种格式。
function toolCallAsPromptText(toolCall) {
    const name = toolCall?.function?.name || toolCall?.name || '';
    let args = toolCall?.function?.arguments ?? toolCall?.arguments ?? {};
    if (typeof args === 'string') {
        try { args = JSON.parse(args || '{}'); } catch (e) { /* 保留原始字符串 */ }
    }
    return JSON.stringify({ tool_call: { name, arguments: args } });
}

function buildToolNameIndex(messages) {
    const names = new Map();
    for (const msg of messages || []) {
        if (msg?.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue;
        for (const tc of msg.tool_calls) {
            if (tc?.id && tc.function?.name) names.set(tc.id, tc.function.name);
        }
    }
    return names;
}

function formatConversation(messages, toolNames = buildToolNameIndex(messages)) {
    let conversation = '';
    for (const msg of messages || []) {
        if (!msg || isSystemRole(msg.role)) continue;
        if (msg.role === 'user') {
            const text = normalizeMessageContent(msg.content);
            if (text) conversation += `User: ${text}\n\n`;
        } else if (msg.role === 'assistant') {
            const text = normalizeMessageContent(msg.content);
            if (text) conversation += `Assistant: ${text}\n\n`;
            for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
                conversation += `Assistant: ${toolCallAsPromptText(tc)}\n\n`;
            }
        } else if (msg.role === 'tool' || msg.role === 'function') {
            // 工具执行结果。不要对单个结果设限：一个
            // 大结果可能正是关键输入。buildBoundedPrompt
            // 会施加统一的全局上限，同时保留最新的尾部内容。
            const name = msg.name || toolNames.get(msg.tool_call_id) || '';
            conversation += `[Tool Result${name ? `: ${name}` : ''}]\n${normalizeMessageContent(msg.content)}\n\n`;
        }
    }
    return conversation.trim();
}

function formatMessages(messages, tools) {
    let systemPrompt = '';
    for (const msg of messages || []) {
        if (msg && isSystemRole(msg.role) && msg.content) {
            systemPrompt += normalizeMessageContent(msg.content) + '\n';
        }
    }
    systemPrompt += formatToolDefinitions(tools);
    return {
        prompt: formatConversation(messages),
        systemPrompt: systemPrompt.trim(),
        toolReminder: formatToolReminder(tools),
    };
}

function hashText(value) {
    return crypto.createHash('sha256').update(String(value)).digest('base64');
}

// 一条客户端消息在后续请求中重放时的身份标识。
// 不包含 assistant 的推理内容：客户端回显时经常将其丢弃。
function conversationMessageKey(msg) {
    const toolCalls = Array.isArray(msg?.tool_calls)
        ? msg.tool_calls.map(tc => [tc?.function?.name || '', String(tc?.function?.arguments ?? ''), tc?.id || ''])
        : [];
    return hashText(JSON.stringify([
        msg?.role || '',
        normalizeMessageContent(msg?.content),
        toolCalls,
        msg?.tool_call_id || '',
    ]));
}

// 决定一次请求必须向 DeepSeek 发送什么。
//  - 'delta'：远程对话已包含本对话的先前轮次，
//    因此只上传新消息（外加一条工具提醒）。
//  - 'full'： 新的远程对话接收完整的（有界）提示词。
// 把全部历史重新发送到已有对话中，会使远程上下文
// 二次增长，直到 DeepSeek 返回空答案或 "content too
// long"，并丢失工具协议（#23、#30）。
function planSessionTurn(session, messages, contextKey) {
    const conversation = (messages || []).filter(msg => msg && !isSystemRole(msg.role));
    const keys = conversation.map(conversationMessageKey);
    if (!session?.id) return { mode: 'full', reason: null, keys };
    // contextKey 在第一轮成功后记录。没有它，说明
    // 远程对话为空（其第一个请求失败了），因此它必须接收
    // 自包含的提示词，包括本地恢复历史。
    if (!session.contextKey) return { mode: 'full', reason: '远程对话尚无已完成的轮次', keys };
    const sent = Array.isArray(session.sentMessageKeys) ? session.sentMessageKeys : [];
    // 不带显式历史的客户端只发送其新输入（一条 user
    // 消息，或上一条答案的工具结果），并依赖
    // 远程对话记住先前轮次。系统提示词若有变化（例如
    // 时间戳），会随之一起发送，而不是丢弃那份记忆。
    if (!conversation.some(msg => msg.role === 'assistant')) {
        return { mode: 'delta', messages: conversation, keys, includeSystem: session.contextKey !== contextKey };
    }
    if (session.contextKey !== contextKey) return { mode: 'full', reason: '系统提示词或工具已变化', keys };
    if (sent.length > 0 && sent.length < keys.length && sent.every((key, index) => keys[index] === key)) {
        // 客户端回显了 DeepSeek 刚产出的 assistant 轮次；
        // 远程对话中已经包含它。
        let start = sent.length;
        while (start < conversation.length && conversation[start].role === 'assistant') start++;
        const delta = conversation.slice(start);
        if (delta.some(msg => msg.role !== 'assistant')) return { mode: 'delta', messages: delta, keys };
        return { mode: 'full', reason: '上一条答案之后没有新输入', keys };
    }
    return { mode: 'full', reason: '对话历史已分叉', keys };
}

function buildDeltaPrompt(deltaMessages, allMessages, toolReminder, maxChars = MAX_UPSTREAM_PROMPT_CHARS, systemPrompt = '') {
    const body = formatConversation(deltaMessages, buildToolNameIndex(allMessages));
    const suffix = toolReminder ? `\n\n${toolReminder}` : '';
    const budget = Math.max(0, maxChars - suffix.length);
    if (systemPrompt) {
        const bounded = buildBoundedPrompt(systemPrompt, '', body, budget);
        return { prompt: bounded.prompt + suffix, compacted: bounded.compacted };
    }
    const bounded = truncatePromptMiddle(body, budget, 0.25);
    return { prompt: bounded + suffix, compacted: bounded.length < body.length };
}

// === HTTP 服务器 ===
const server = http.createServer(async (req, res) => {
    const requestOrigin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (!isBrowserOriginAllowed(requestOrigin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '不允许该浏览器来源', type: 'cors_error' } }));
        return;
    }
    if (requestOrigin) res.setHeader('Access-Control-Allow-Origin', normalizeOrigin(requestOrigin));
    setCorsResponseHeaders(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const isPublicProbe = req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health' || url.pathname === '/readyz');
    if (!isPublicProbe && !isProxyAuthorized(req.headers.authorization, PROXY_API_KEY, req.headers['x-api-key'])) {
        res.writeHead(401, {
            'Content-Type': 'application/json',
            'WWW-Authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ error: { message: '代理 API 密钥无效或缺失', type: 'authentication_error' } }));
        return;
    }

    // 健康检查
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
        const includePrivateStatus = !PROXY_API_KEY || isProxyAuthorized(req.headers.authorization, PROXY_API_KEY, req.headers['x-api-key']);
        const health = { status: 'ok', service: 'FreeDeepseekAPI', watermark: FORGETMEAI_WATERMARK };
        if (includePrivateStatus) Object.assign(health, {
            models: SUPPORTED_MODEL_IDS,
            unsupported_models: Object.keys(MODEL_CONFIGS).filter(id => !MODEL_CONFIGS[id].supported),
            agents: sessions.size,
            in_flight: inFlight,
            accounts: accounts.map(accountStatus),
            config_ready: hasAuthConfig(),
            session_reuse: { strategy: '按 x-agent-session/user 粘性复用', ttl_minutes: Math.round(SESSION_TTL_MS / 60000), max_messages: MAX_MESSAGE_DEPTH, reset_all: 'POST /reset-session?agent=all' },
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(health));
        return;
    }

    // 就绪探针（不同于上面的存活检查）：除非至少有
    // 一个账号现在能提供服务，否则返回 503，这样聚合器/负载均衡就不会把流量路由到冷池。
    if (req.method === 'GET' && url.pathname === '/readyz') {
        if (IS_WUXIGPT) {
            const status = require('./lib/wuxigpt_bridge').getBridge().status();
            res.writeHead(status.extension_polling ? 200 : 503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ready: status.extension_polling, backend: BACKEND }));
            return;
        }
        const now = Date.now();
        const ready = accounts.filter(a => a.config.token && a.config.cookie && a.cooldownUntil <= now).length;
        res.writeHead(ready > 0 ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ready: ready > 0, ready_accounts: ready, total_accounts: accounts.length }));
        return;
    }

    // 模型：OpenAI 兼容列表只暴露已验证可通过本代理工作的别名。
    if (req.method === 'GET' && url.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (IS_WUXIGPT) {
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'wuxigpt', object: 'model', owned_by: 'wuxigpt' }] }));
            return;
        }
        res.end(JSON.stringify({ object: 'list', data: SUPPORTED_MODEL_IDS.map(id => ({ id, object: 'model', created: 1700000000, owned_by: 'deepseek-web', real_model: MODEL_CONFIGS[id].real_model, capabilities: MODEL_CONFIGS[id].capabilities })) }));
        return;
    }

    // 完整映射，包括已观察到但目前无法通过直连 API 使用的 Web 模型。
    if (req.method === 'GET' && (url.pathname === '/v1/model-capabilities' || url.pathname === '/api/model-capabilities')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (IS_WUXIGPT) {
            res.end(JSON.stringify({ object: 'model_capabilities', data: [{ id: 'wuxigpt', capabilities: { chat: true, streaming: true, tools: true, vision: false } }] }));
            return;
        }
        res.end(JSON.stringify({ object: 'model_capabilities', watermark: FORGETMEAI_WATERMARK, data: ALL_MODEL_CAPABILITIES }));
        return;
    }

    // 会话状态
    if (req.method === 'GET' && url.pathname === '/v1/sessions') {
        const agentList = [];
        for (const [agentId, session] of sessions) {
            agentList.push({
                agent: agentId,
                session_id: session.id,
                message_count: session.messageCount,
                account: session.accountId,
                history_size: session.history.length,
                tracked_messages: (session.sentMessageKeys || []).length,
                remote_chars: session.remoteChars || 0,
                busy: session.busy === true,
                age_min: session.createdAt ? Math.round((Date.now() - session.createdAt) / 60000) : 0,
            });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ agents: agentList, total: agentList.length }));
        return;
    }

    // 重置指定 agent 的会话（未指定 agent 时重置全部）
    if (req.method === 'POST' && url.pathname === '/reset-session') {
        const agentId = url.searchParams.get('agent') || 'default';
        if (IS_WUXIGPT) {
            require('./lib/wuxigpt_bridge').getBridge().resetAgent(agentId);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'wuxigpt_session_reset', agent: agentId }));
            return;
        }
        if (agentId === 'all') {
            const count = sessions.size;
            sessions.clear();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'all_sessions_cleared', count }));
            return;
        }
        const session = sessions.get(agentId);
        if (!session) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `该 agent 没有会话：${agentId}` }));
            return;
        }
        const historyCount = session.history.length;
        const historyPreview = session.history.map(e => e.user.substring(0, 40)).join(' | ');
        resetRemoteSession(session);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'session_reset', agent: agentId, history_preserved: historyCount, history: historyPreview }));
        return;
    }

    const apiMode = url.pathname === '/v1/messages'
        ? 'anthropic'
        : (url.pathname === '/v1/responses' ? 'responses' : 'openai');
    const acceptedPostPaths = ['/v1/chat/completions', '/v1/messages', '/v1/responses'];
    if (req.method !== 'POST' || !acceptedPostPaths.includes(url.pathname)) {
        res.writeHead(404); res.end('未找到'); return;
    }

    // 背压：直接拒绝，而不是无限扇出并发的上游工作。
    if (inFlight >= MAX_CONCURRENT) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2' });
        res.end(JSON.stringify({ error: { message: `服务器繁忙（${inFlight}/${MAX_CONCURRENT} 个请求处理中）。请稍后重试。`, type: 'overloaded' } }));
        return;
    }

    const MAX_BODY_BYTES = 10 * 1024 * 1024;  // 聊天载荷很小；在 JSON.parse 之前限制内存
    // 收集原始字节后一次性解码：逐块解码会损坏任何
    // 跨 TCP 分块拆开的多字节字符（西里尔字母、CJK、表情符号）。
    const bodyChunks = [];
    let bodyBytes = 0;
    let bodyTooLarge = false;
    req.on('data', chunk => {
        if (bodyTooLarge) return;
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_BODY_BYTES) {
            bodyTooLarge = true;
            bodyChunks.length = 0;
            sendJsonError(res, 413, '请求体过大', 'payload_too_large', {}, { 'Connection': 'close' });
            return;
        }
        bodyChunks.push(chunk);
    });
    req.on('end', async () => {
        if (bodyTooLarge) return;
        const body = Buffer.concat(bodyChunks).toString('utf8');
        inFlight++;
        let clientGone = false;
        // 取消本次请求的每一个上游调用（PoW、创建对话、
        // 答案流），一旦没人再等结果。
        const requestAbort = new AbortController();
        // 本次请求的每个上游调用都监听此信号；重试
        // 可能超过 EventTarget 监听器的默认警告阈值。
        events.setMaxListeners(0, requestAbort.signal);
        res.on('close', () => {
            if (res.writableFinished) return;
            clientGone = true;
            requestAbort.abort(new Error('客户端已断开连接'));
        });
        const requestStartedAt = Date.now();
        const deadlineHit = () => Date.now() - requestStartedAt > REQUEST_DEADLINE_MS;
        let activeSession = null;
        let activeAgentId = null;
        let lockedSession = null;
        let live = null;
        let keepAliveTimer = null;
        // 以客户端协议返回错误响应：尚未流式发送时返回 JSON 错误，
        // 流已开始后则返回流内错误事件。
        const respondError = (status, error, headers = {}) => {
            if (live) { live.fail(status, error, headers); return; }
            if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
            res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
            res.end(JSON.stringify({ error }));
        };
        // 一旦 DeepSeek 在本次请求中接受了一次补全就置位；只有那时
        // 远程对话才可能包含客户端不知道的轮次。
        let remoteTouched = false;
        try {
            let rawParams;
            try { rawParams = JSON.parse(body || '{}'); }
            catch (e) {
                sendJsonError(res, 400, `请求体不是有效的 JSON：${e.message}`, 'invalid_request_error');
                return;
            }
            if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
                sendJsonError(res, 400, '请求体必须是 JSON 对象', 'invalid_request_error');
                return;
            }
            const params = normalizeApiParams(rawParams, apiMode);
            const messages = Array.isArray(params.messages)
                ? params.messages.filter(m => m && typeof m === 'object')
                : [];
            if (messages.length === 0) {
                sendJsonError(res, 400, 'messages 必须是非空数组', 'invalid_request_error');
                return;
            }
            const tools = Array.isArray(params.tools) ? params.tools : [];
            const stream = params.stream === true;
            const requestedModel = String(params.model || (IS_WUXIGPT ? 'wuxigpt' : 'deepseek-chat')).toLowerCase();
            // wuxigpt 后端由站点自己的模型应答，沿用 deepseek 别名表做校验没有意义，
            // 因此在此模式下跳过 deepseek 专属的模型校验。
            if (!IS_WUXIGPT) {
                if (!isKnownModel(requestedModel)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: `未知模型：${requestedModel}`, type: 'invalid_model', supported_models: SUPPORTED_MODEL_IDS, model_capabilities_url: '/v1/model-capabilities' } }));
                    return;
                }
                if (!isSupportedModel(requestedModel)) {
                    const cfg = resolveModelConfig(requestedModel);
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: `${requestedModel} 目前不支持通过此 DeepSeek Web API 路径使用`, type: 'unsupported_model', model: requestedModel, real_model: cfg.real_model, reason: cfg.unavailable_reason, capabilities: cfg.capabilities, supported_models: SUPPORTED_MODEL_IDS } }));
                    return;
                }
            }
            // 使用远程 IP 做会话隔离（本地得到 'dev-agent'，外部按 IP 区分）
            const remoteAddr = req.socket.remoteAddress || 'unknown';
            const affinity = req.headers['session_id'] || req.headers['x-session-affinity'] ||
                req.headers['x-session-id'] || req.headers['session-id'];
            const requestedSession = req.headers['x-agent-session'] || (IS_WUXIGPT && affinity) || params.session || params.user;
            const agentId = requestedSession
                ? String(requestedSession)
                : ((remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1') ? 'dev-agent' : remoteAddr);
            const agentTag = `[${agentId}]`;
            activeAgentId = agentId;

            // "/new" 命令：如果最新一条 user 消息恰好是 "/new"（忽略空白），
            // 就重置该 agent 的 DeepSeek 会话/历史，而不是向 DeepSeek 转发任何内容。
            const lastUserMessage = [...messages].reverse().find(m => m.role === 'user');
            const lastUserText = lastUserMessage ? normalizeMessageContent(lastUserMessage.content).trim() : '';
            if (lastUserText === '/new') {
                const existing = sessions.get(agentId);
                const historyCount = existing ? existing.history.length : 0;
                sessions.set(agentId, createSession());
                if (IS_WUXIGPT) { require('./lib/wuxigpt_bridge').getBridge().resetAgent(agentId); }
                console.log(`${agentTag} 已收到 /new — 会话已重置（已清除历史：${historyCount}）`);
                const confirmation = buildTextResponse('已开始新对话。会话和历史已重置。', '/new', requestedModel);
                sendCompletion(res, apiMode, stream, confirmation);
                return;
            }

            if (IS_WUXIGPT) {
                const { policy, parseReply, valid } = require('./lib/tool_calls');
                let rules;
                try { rules = policy(params, tools); }
                catch (e) { return respondError(400, { type: 'invalid_request_error', message: e.message }); }
                const enabled = rules.schemas.size > 0;
                const bridge = require('./lib/wuxigpt_bridge').getBridge();
                // 同名工具可并行调用，保留每个请求和结果的配对标识。
                const names = buildToolNameIndex(messages);
                const history = messages.map(m => {
                    if (m.role === 'tool' && m.tool_call_id) return { ...m,
                        name: m.name || names.get(m.tool_call_id), content: '[call_id=' + m.tool_call_id + '] ' + normalizeMessageContent(m.content) };
                    if (m.role === 'assistant' && m.tool_calls?.length) return { ...m,
                        content: [normalizeMessageContent(m.content), ...m.tool_calls.map(tc =>
                            '[call_id=' + tc.id + '] ' + toolCallAsPromptText(tc))].filter(Boolean).join('\n'),
                        tool_calls: [] };
                    return m;
                });
                const { prompt, systemPrompt } = formatMessages(history, []);
                const system = [systemPrompt, formatToolDefinitions(rules.available, rules.parallel, true), rules.instruction]
                    .filter(Boolean).join('\n');
                if (enabled && system.length >= MAX_UPSTREAM_PROMPT_CHARS) {
                    return respondError(400, { type: 'invalid_request_error', message: '系统指令和工具定义超出上下文预算' });
                }
                const freshPrompt = buildBoundedPrompt(system, '', prompt).prompt;
                const reminder = enabled ? '[Tool reminder] ' + [...rules.schemas.keys()].join(', ') +
                    ' ' + TOOL_CALL_FORMAT + ' ' + rules.instruction : '';
                const turn = { id: true, contextKey: hashText(system),
                    sentMessageKeys: history.filter(m => !isSystemRole(m.role)).map(conversationMessageKey) };
                const plan = previous => {
                    if (!previous?.accepted) return null;
                    const next = planSessionTurn(previous, history, turn.contextKey);
                    if (next.mode !== 'delta') return null;
                    return buildDeltaPrompt(next.messages, messages, reminder, MAX_UPSTREAM_PROMPT_CHARS,
                        next.includeSystem ? system : '').prompt;
                };
                const input = messages.map(m => normalizeMessageContent(m.content)).join('\n');
                if (stream) {
                    live = createStreamWriter(res, apiMode, { model: requestedModel, promptTokens: estimateTokens(input) });
                    keepAliveTimer = setInterval(() => {
                        if (!clientGone && Date.now() - Math.max(requestStartedAt, live.lastWriteAt) >= STREAM_KEEPALIVE_MS) live.keepAlive();
                    }, 1000);
                    keepAliveTimer.unref();
                }
                const push = live && !enabled && live.source('content');
                const think = live && !enabled && live.source('reasoning');
                try {
                    await bridge.ensureStarted();
                    for (let attempt = 0; attempt < 2; attempt++) {
                        const remaining = REQUEST_DEADLINE_MS - (Date.now() - requestStartedAt);
                        if (clientGone) return;
                        if (remaining <= 0) throw Error('请求超时');
                        const result = await bridge.askContinuation(agentId, {
                            freshPrompt: attempt ? appendPromptInstruction(freshPrompt,
                                'Invalid format. Use only declared tools and complete JSON arguments. ' + rules.instruction) : freshPrompt,
                            plan: attempt ? () => null : plan, turn, tools: enabled, signal: requestAbort.signal,
                            timeoutSec: Math.ceil(remaining / 1000),
                            onDelta: push ? (body, reasoning) => { if (reasoning) think(reasoning); if (body) push(body); } : null,
                        });
                        if (clientGone) return;
                        let calls;
                        let threw = false;
                        try {
                            calls = parseReply(result.reply, rules, { parseJsonLenient: parseLooseJson, coerceToolCallObject, parseToolCall, looksLikeToolCallMarkup });
                        } catch { threw = true; calls = []; }
                        // 兜底：模型本意是调用工具，但把 JSON 混在了普通过渡语里。
                        if (!calls.length && !threw) calls = extractInlineToolCalls(result.reply, rules, valid);
                        if (!calls.length && threw) {
                            if (!attempt) continue;
                            return respondError(502, { type: 'malformed_tool_call', message: '工具调用校验失败，已重试一次' });
                        }
                        const response = calls.length
                            ? buildToolCallResponse(calls, requestedModel, input)
                            : buildTextResponse(result.reply, input, requestedModel, result.reasoning);
                        turn.accepted = true;
                        if (live) live.finish(response);
                        else sendCompletion(res, apiMode, false, response);
                        return;
                    }
                } catch (e) {
                    if (!clientGone) respondError(502, { type: 'wuxigpt_bridge_error', message: e.message });
                }
                return;
            }

            const { prompt, systemPrompt, toolReminder } = formatMessages(messages, tools);
            // 用量统计时，计算客户端的原始输入 — 而不是
            // 代理展开后的 fullPrompt（system + 注入的工具 + 历史）— 这样
            // prompt_tokens 反映调用方实际发送的内容。
            const clientPromptText = messages.map(m => normalizeMessageContent(m.content)).join('\n');
            const allowedToolNames = new Set(tools
                .filter(tool => tool?.type === 'function' && tool.function?.name)
                .map(tool => tool.function.name));

            // stream=true：纯文本答案在 DeepSeek 还在
            // 书写时就发给客户端。有工具时，答案可能最终是
            // 工具调用，因此先缓冲，只发送保活信号。
            if (stream) {
                live = createStreamWriter(res, apiMode, { model: requestedModel, promptTokens: estimateTokens(clientPromptText) });
                keepAliveTimer = setInterval(() => {
                    if (Date.now() - Math.max(requestStartedAt, live.lastWriteAt) >= STREAM_KEEPALIVE_MS) live.keepAlive();
                }, 1000);
                keepAliveTimer.unref();
            }
            const liveProgress = () => {
                if (!live || allowedToolNames.size > 0) return null;
                const pushReasoning = live.source('reasoning');
                const pushContent = live.source('content');
                return (content, reasoning) => { pushReasoning(reasoning); pushContent(content); };
            };

            // 一个 DeepSeek 对话一次只生成一个答案，此时发送的第二轮
            // 会落到错误的父消息上。
            // 第一个请求独占该 agent 的对话；重叠的请求（例如
            // 来自同一主机的 Hermes 后台审查）会在一个私有的、
            // 一次性对话中运行，而不是破坏它（#23）。
            const agentSession = getOrCreateAgentSession(agentId);
            const ephemeral = agentSession.busy === true;
            const session = ephemeral ? createSession() : agentSession;
            if (ephemeral) {
                console.log(`${agentTag} agent 会话正忙；本次并发请求将在单独的 DeepSeek 对话中处理。`);
            } else {
                agentSession.busy = true;
                lockedSession = agentSession;
            }
            activeSession = session;

            // 在决定发送什么之前，先轮换受 TTL/深度/大小限制的会话，
            // 这样替代对话能接收完整的提示词。
            const promptRollover = prepareSessionForPrompt(session);
            if (promptRollover) {
                console.log(`${agentTag} 会话 ${promptRollover.failedSessionId} 已在构建提示词前重置（${promptRollover.reason}）；恢复历史已保留。`);
            }

            // 只发送最新消息的客户端，在必须启动新的远程对话时
            // 依赖本地恢复历史。
            const recoveryHistoryPrefix = hasExplicitConversationHistory(messages)
                ? ''
                : buildRecoveryHistoryPrefix(agentSession.history);
            const freshPromptBuild = buildBoundedPrompt(systemPrompt, recoveryHistoryPrefix, prompt);
            const contextKey = hashText(systemPrompt);
            const plan = planSessionTurn(session, messages, contextKey);
            let fullPrompt;
            let promptCompacted;
            if (plan.mode === 'delta') {
                const delta = buildDeltaPrompt(plan.messages, messages, toolReminder, MAX_UPSTREAM_PROMPT_CHARS, plan.includeSystem ? systemPrompt : '');
                fullPrompt = delta.prompt;
                promptCompacted = delta.compacted;
                console.log(`${agentTag} 正在向现有 DeepSeek 对话发送 ${plan.messages.length} 条新消息（${fullPrompt.length} 字符${delta.compacted ? '，已压缩' : ''}）`);
            } else {
                if (session.id) {
                    console.log(`${agentTag} 正在开始新的 DeepSeek 对话：${plan.reason}。`);
                    resetRemoteSession(session);
                }
                fullPrompt = freshPromptBuild.prompt;
                promptCompacted = freshPromptBuild.compacted;
                if (freshPromptBuild.compacted) {
                    console.log(`${agentTag} 已压缩上游提示词 ${freshPromptBuild.originalChars} -> ${freshPromptBuild.promptChars} 字符${freshPromptBuild.historyDropped ? '（已丢弃恢复历史）' : ''}`);
                }
            }
            if (promptCompacted) markContextCompacted(res);

            // 图片：新消息的图片进入复用的对话，
            // 对话中最近的图片进入新对话。
            const attachments = IMAGE_UPLOAD_ENABLED ? {
                delta: plan.mode === 'delta' ? collectImages(plan.messages) : [],
                full: collectImages(messages),
                deadlineAt: requestStartedAt + REQUEST_DEADLINE_MS,
            } : null;

            let lastAccount = null;
            // 调用 DeepSeek；当前账号被拒绝（401/403）或被限流（429）时，
            // 在另一个账号上重放请求。重放
            // 总是开始新对话，因此它得到自包含的提示词。
            const callDeepSeek = async (promptText, freshPrompt = promptText, callAttachments = attachments) => {
                for (let attempt = 0; ; attempt++) {
                    throwIfAborted(requestAbort.signal);
                    try {
                        const call = await askDeepSeekStream(promptText, agentId, requestedModel, freshPrompt, session, requestAbort.signal, callAttachments);
                        remoteTouched = true;
                        lastAccount = call.account;
                        return call;
                    } catch (error) {
                        const failedAccountId = session.accountId;
                        if (!isAccountLevelError(error) || attempt + 1 >= accounts.length
                            || !hasOtherReadyAccount(failedAccountId) || requestAbort.signal.aborted || deadlineHit()) {
                            throw error;
                        }
                        console.log(`${agentTag} 账号 ${failedAccountId} 失败（HTTP ${error.status}）；正在换另一个账号重试。`);
                        resetRemoteSession(session);
                        promptText = freshPrompt;
                    }
                }
            };

            // 读取 DeepSeek SSE 流 — 返回 { content, reasoningContent, messageId, finishReason, modelError }
            async function readDeepSeekResponse(call, onProgress = null) {
                let buffer = '';
                let lastPath = null;
                const fragments = [];
                let fullContent = '';
                let reasoningContent = '';
                let newMessageId = null;
                let finishReason = null;
                let responseStatus = null;
                let modelError = null;

                const rebuildFragmentState = () => {
                    const { responseText, thinkText } = rebuildFragmentText(fragments);
                    if (responseText) fullContent = responseText;
                    reasoningContent = thinkText;
                };

                const appendFragments = (value) => {
                    const incoming = Array.isArray(value) ? value : [value];
                    for (const fragment of incoming) {
                        if (fragment && typeof fragment === 'object') fragments.push({ ...fragment });
                    }
                    rebuildFragmentState();
                };

                const handleLine = (rawLine) => {
                    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
                    if (!line.startsWith('data:')) return;
                    const payload = line.slice(5).trimStart();
                    if (!payload || payload === '[DONE]') return;
                    let d;
                    try { d = JSON.parse(payload); } catch (e) { return; }
                    if (!d || typeof d !== 'object') return;
                    if (d.response_message_id !== undefined && !newMessageId) newMessageId = d.response_message_id;
                    if (isDeepSeekModelErrorEvent(d)) {
                        modelError = { type: d.type || 'error', content: d.content || '', finish_reason: d.finish_reason || null };
                    }
                    if (d.finish_reason) {
                        finishReason = d.finish_reason;
                    }
                    if (d.p !== undefined) lastPath = d.p;
                    if (d.v && typeof d.v === 'object' && d.v.response) {
                        if (d.v.response.message_id !== undefined) {
                            newMessageId = d.v.response.message_id;
                        }
                        if (d.v.response.content !== undefined) {
                            fullContent = d.v.response.content;
                        }
                        if (Array.isArray(d.v.response.fragments)) {
                            fragments.length = 0;
                            appendFragments(d.v.response.fragments);
                        }
                        if (d.v.response.finish_reason !== undefined) {
                            finishReason = d.v.response.finish_reason;
                        }
                        if (typeof d.v.response.status === 'string') responseStatus = d.v.response.status;
                    }
                    if (lastPath === 'response/fragments' && d.v !== undefined) {
                        appendFragments(d.v);
                    }
                    if (lastPath === 'response' && d.v !== undefined) {
                        applyResponsePatchOperations(d.v, appendFragments);
                    }
                    if (lastPath === 'response/fragments/-1/content' && d.v !== undefined && typeof d.v !== 'object') {
                        if (fragments.length > 0) {
                            const lastFragment = fragments[fragments.length - 1];
                            lastFragment.content = `${lastFragment.content || ''}${d.v}`;
                            rebuildFragmentState();
                        }
                    }
                    if (lastPath === 'response/content' && d.v !== undefined && typeof d.v !== 'object') {
                        fullContent += d.v;
                    }
                    if (lastPath === 'response/finish_reason' && d.v !== undefined) {
                        finishReason = d.v;
                    }
                    if (lastPath === 'response/status' && typeof d.v === 'string') {
                        responseStatus = d.v;
                    }
                };

                const decoder = new TextDecoder();  // 单个实例：保留跨分块拆开的多字节字符（西里尔字母/表情符号）
                for await (const chunk of readStreamWithTimeouts(call.resp)) {
                    buffer += decoder.decode(chunk, { stream: true });
                    const lines = buffer.split('\n');
                    buffer = lines.pop() || '';
                    for (const line of lines) handleLine(line);
                    if (onProgress) onProgress(fullContent, reasoningContent);
                }
                buffer += decoder.decode();
                if (buffer) handleLine(buffer);
                if (onProgress) onProgress(fullContent, reasoningContent);

                // DeepSeek 把在输出上限处被截断的答案标记为
                // INCOMPLETE；将其暴露为 'length'，以便触发续写。
                if (!finishReason && /^INCOMPLETE$/i.test(String(responseStatus || ''))) finishReason = 'length';

                if (newMessageId) {
                    session.parentMessageId = newMessageId;
                    session.messageCount++;
                } else {
                    console.log(`${agentTag} 警告：无法提取 message_id`);
                }
                session.remoteChars = (session.remoteChars || 0) + fullContent.length + reasoningContent.length;

                if (fullContent.trim() && isRateLimitError(modelError)) {
                    const retryAfter = String(Math.ceil(RATE_LIMIT_COOLDOWN_MS / 1000));
                    markAccountFailure(call.account, 429, '流中触发限流', retryAfter, RATE_LIMIT_COOLDOWN_MS);
                    throw createUpstreamHttpError(429, modelError.content, retryAfter);
                }

                return { content: fullContent, reasoningContent, messageId: newMessageId, finishReason, modelError };
            }

            const startTime = Date.now();
            let firstResult;
            try {
                const initialCall = await callDeepSeek(fullPrompt, freshPromptBuild.prompt);
                if (initialCall.promptUsed !== fullPrompt) {
                    // 计划的增量无法使用（账号轮换或
                    // 会话轮换）：新对话得到了完整提示词。
                    fullPrompt = initialCall.promptUsed;
                    if (freshPromptBuild.compacted) {
                        promptCompacted = true;
                        markContextCompacted(res);
                    }
                }
                firstResult = await readDeepSeekResponse(initialCall, liveProgress());
            } catch (error) {
                // 溢出的远程对话即使在一次新对话尝试后，仍会被以 HTTP 400 拒绝。
                // 让下面的压缩循环
                // 用更小的提示词重试，而不是立即失败。
                if (!isContextTooLongError(error)) throw error;
                console.log(`${agentTag} DeepSeek 以提示词过长为由拒绝；正在用压缩后的提示词重试。`);
                resetRemoteSession(session);
                firstResult = { content: '', reasoningContent: '', finishReason: null, modelError: { type: 'error', content: error.message } };
            }
            let fullContent = sanitizeContent(firstResult.content || '');
            let reasoningContent = sanitizeContent(firstResult.reasoningContent || '');
            let { finishReason, modelError } = firstResult;
            const elapsed = Date.now() - startTime;
            console.log(`${agentTag} 已收到 ${fullContent.length} 字符（另有 ${reasoningContent.length} 个推理字符），耗时 ${elapsed}ms（msg#${session.messageCount}）`);

            // 空响应/上下文溢出/限流恢复。每次重试都得到一个
            // 新的远程会话；对于溢出，还会得到更小的提示词；
            // 有界的尝试次数可防止重试风暴。
            let retryAttempt = 0;
            while (!fullContent || fullContent.trim().length === 0) {
                // 如果客户端已挂断或已超出请求预算，就提前停止 —
                // 没必要为一个已死的套接字再消耗 PoW 求解和账号配额。
                if (clientGone) {
                    console.log(`${agentTag} 客户端已断开连接；放弃空响应重试循环`);
                    resetRemoteSession(session);
                    return;
                }
                if (deadlineHit()) { console.log(`${agentTag} 已达到请求截止时限；停止空响应重试循环`); break; }
                const contextTooLong = isContextTooLongError(modelError);
                if (!contextTooLong && isRateLimitError(modelError)) {
                    markAccountFailure(lastAccount, 429, '流中触发限流', null, RATE_LIMIT_COOLDOWN_MS);
                    if (!hasOtherReadyAccount(lastAccount?.id)) break;
                } else if (modelError && !contextTooLong) {
                    break;
                }
                if (retryAttempt >= MAX_EMPTY_RETRIES) break;
                retryAttempt++;

                const retryRatio = contextTooLong
                    ? Math.max(0.35, 0.8 - retryAttempt * 0.2)
                    : Math.max(0.5, 1 - retryAttempt * 0.2);
                const retryBudget = Math.max(MIN_UPSTREAM_PROMPT_CHARS, Math.floor(MAX_UPSTREAM_PROMPT_CHARS * retryRatio));
                const retryBuild = buildRetryPrompt(systemPrompt, recoveryHistoryPrefix, prompt, freshPromptBuild.prompt, retryBudget);
                const retryPrompt = retryBuild.prompt;
                if (retryBuild.compacted) {
                    promptCompacted = true;
                    markContextCompacted(res);
                }
                const reason = contextTooLong ? '上下文过长的响应' : (modelError ? '触发限流的响应' : '空响应');
                console.log(`${agentTag} ${reason}（msg#${session.messageCount}，重试 ${retryAttempt}/${MAX_EMPTY_RETRIES}，prompt=${retryPrompt.length} 字符）。正在重置会话...`);
                resetRemoteSession(session);
                // 重试前短暂延迟，让 DeepSeek 喘口气
                await new Promise(r => setTimeout(r, Math.min(500 * retryAttempt, 1500)));
                const retryCall = await callDeepSeek(retryPrompt);
                const retryState = normalizeRetryResponse(await readDeepSeekResponse(retryCall, liveProgress()));
                fullPrompt = retryPrompt;
                modelError = retryState.modelError;
                // 先前的空响应可能带有 finish_reason=length。
                // 绝不要把它泄露到未提供原因的成功重试中。
                finishReason = retryState.finishReason;
                if (retryState.content && retryState.content.trim().length > 0) {
                    console.log(`${agentTag} 重试 ${retryAttempt} 成功`);
                    fullContent = retryState.content;
                    reasoningContent = retryState.reasoningContent;
                }
            }

            if (!fullContent || fullContent.trim().length === 0) {
                const timedOut = deadlineHit();
                const failureClass = classifyRecoveryFailure(modelError, timedOut);
                const failure = resetRemoteSession(session);
                const errorType = failureClass.type;
                const errorMessage = modelError?.content
                    || (timedOut
                        ? '在恢复空响应期间已达到 DeepSeek 请求截止时限'
                        : `DeepSeek 在 ${retryAttempt} 次重试后仍返回空内容`);
                console.log(`${agentTag} ${errorType}，已重试 ${retryAttempt} 次。放弃。`);
                const headers = {};
                if (failureClass.status === 429) headers['Retry-After'] = String(Math.ceil(RATE_LIMIT_COOLDOWN_MS / 1000));
                respondError(failureClass.status, {
                        message: errorMessage,
                        type: errorType,
                        agent: agentId,
                        failed_session_id: failure.failedSessionId,
                        message_count: failure.failedMessageCount,
                        history_length: agentSession.history.length,
                        account: failure.accountId,
                        retry_attempts: retryAttempt,
                        upstream_prompt_chars: fullPrompt.length,
                        prompt_compacted: promptCompacted,
                        model: requestedModel,
                        real_model: resolveModelConfig(requestedModel).real_model,
                }, headers);
                return;
            }

            // 自动续写：DeepSeek 在其输出上限处停止
            //（finish_reason 'length' / status INCOMPLETE），因此请求其余部分。
            // 完整的答案无论多长都绝不“续写”：
            // 追加额外文本会损坏较大的工具调用参数。
            let continuationRounds = 0;
            const MAX_CONTINUATION = 2;
            while (finishReason === 'length' && continuationRounds < MAX_CONTINUATION) {
                if (clientGone || deadlineHit()) break;
                continuationRounds++;
                console.log(`${agentTag} 响应 ${fullContent.length} 字符（finish=${finishReason}）。正在自动续写（${continuationRounds}/${MAX_CONTINUATION}）...`);
                await new Promise(r => setTimeout(r, 500));
                const contBeforeId = session.accountId;
                const continuationRecoveryPrompt = appendPromptInstruction(
                    `${freshPromptBuild.prompt}\n\n[Assistant response so far]\n${fullContent}`,
                    'Continue the assistant response from exactly where it stopped. Do not restart or repeat completed sections.'
                );
                let continuationCall;
                try {
                    // 复用的对话已经有本轮的图片。
                    continuationCall = await callDeepSeek('continue', continuationRecoveryPrompt, attachments && { ...attachments, delta: [] });
                } catch (error) {
                    // 目前为止的答案仍然有用：将其作为截断的答案返回
                    //（finish_reason 'length'），而不是让请求失败。
                    if (requestAbort.signal.aborted) throw error;
                    console.log(`${agentTag} 续写失败（${error.message}）；返回部分答案`);
                    // 该调用可能留下了一个空的替代对话。
                    resetRemoteSession(session);
                    break;
                }
                const { account: contAccount } = continuationCall;
                // 跨账号续写仅在该调用
                // 检测到该重置并发送了完整恢复提示词时才有效。如果意外的
                // 轮换绕过了该守卫，就在返回客户端之前丢弃新的
                // 远程会话（#20）。
                if (!isContinuationRecoverySafe(contBeforeId, continuationCall)) {
                    console.log(`${agentTag} 续写已轮换到 ${contAccount.id} ≠ ${contBeforeId} — 跳过（外部会话）`);
                    continuationCall.resp.abortController?.abort(new Error('外部会话'));
                    resetRemoteSession(session);
                    break;
                }
                let contResult;
                try {
                    // 不做实时流式发送：续写内容仅在通过
                    // 下面的检查后才保留；finish() 发送保留的部分。
                    contResult = await readDeepSeekResponse(continuationCall);
                    if (isRateLimitError(contResult.modelError)) {
                        const retryAfter = String(Math.ceil(RATE_LIMIT_COOLDOWN_MS / 1000));
                        markAccountFailure(continuationCall.account, 429, '续写时触发限流', retryAfter, RATE_LIMIT_COOLDOWN_MS);
                        throw createUpstreamHttpError(429, contResult.modelError.content, retryAfter);
                    }
                } catch (error) {
                    if (requestAbort.signal.aborted || (Number(error?.status) === 429 && error?.type === 'rate_limit_error')) throw error;
                    console.log(`${agentTag} 续写流失败（${error.message}）；返回部分答案`);
                    resetRemoteSession(session);
                    break;
                }
                const contContent = contResult && contResult.content ? sanitizeContent(contResult.content) : '';
                const contReasoning = contResult && contResult.reasoningContent ? sanitizeContent(contResult.reasoningContent) : '';
                if (contContent && contContent.trim().length > 0 && !contContent.includes('I am an AI')) {
                    fullContent += contContent;
                    if (contReasoning) reasoningContent += (reasoningContent ? '\n' : '') + contReasoning;
                    finishReason = contResult.finishReason;
                    console.log(`${agentTag} 续写新增 ${contContent.length} 字符（总计：${fullContent.length}）`);
                } else {
                    console.log(`${agentTag} 续写未返回有用内容，停止`);
                    break;
                }
            }

            let toolCall = allowedToolNames.size > 0 ? parseToolCall(fullContent) : null;
            if (toolCall && !allowedToolNames.has(toolCall.name)) {
                console.log(`${agentTag} 模型请求了未知工具 ${toolCall.name}；正在尝试修复格式。`);
                toolCall = null;
            }

            // 如果旧式、XML 或 DSML 工具标记被截断或
            // 格式错误，就重试一次。绝不要把原始 DSML 作为正常 assistant 轮次透传。
            if (allowedToolNames.size > 0 && !toolCall && looksLikeToolCallMarkup(fullContent) && !clientGone && !deadlineHit()) {
                console.log(`${agentTag} 检测到工具调用标记但无效/被截断（${fullContent.length} 字符）。正在用更严格的提示词重试...`);
                resetRemoteSession(session);
                await new Promise(r => setTimeout(r, 1000));
                const strictPrompt = appendPromptInstruction(
                    freshPromptBuild.prompt,
                    `[STRICT INSTRUCTION] Your previous response contained incomplete or invalid tool-call markup. Keep arguments short and output ONLY strict JSON: ${TOOL_CALL_FORMAT} (escape backslashes and newlines inside strings). Available tools: ${[...allowedToolNames].join(', ').substring(0, 1500)}`
                );
                const retryCall2 = await callDeepSeek(strictPrompt);
                const retryResult2 = await readDeepSeekResponse(retryCall2);
                const retryContent2 = retryResult2 && retryResult2.content ? sanitizeContent(retryResult2.content) : '';
                if (retryContent2 && retryContent2.trim()) {
                    const retryTc = parseToolCall(retryContent2);
                    if (retryTc && allowedToolNames.has(retryTc.name)) {
                        console.log(`${agentTag} 使用严格提示词重试成功：${retryTc.name}`);
                        fullContent = retryContent2;
                        reasoningContent = retryResult2.reasoningContent ? sanitizeContent(retryResult2.reasoningContent) : '';
                        toolCall = retryTc;
                    } else if (!looksLikeToolCallMarkup(retryContent2)) {
                        // 模型这次选择用纯文本回答。
                        console.log(`${agentTag} 严格重试返回了纯文本答案，而非工具标记。`);
                        fullContent = retryContent2;
                        reasoningContent = retryResult2.reasoningContent ? sanitizeContent(retryResult2.reasoningContent) : '';
                        finishReason = retryResult2.finishReason;
                    } else {
                        console.log(`${agentTag} 重试仍包含损坏的工具标记。返回安全错误，而不将其作为文本泄露。`);
                        reasoningContent = retryResult2.reasoningContent ? sanitizeContent(retryResult2.reasoningContent) : reasoningContent;
                    }
                }
            }

            if (allowedToolNames.size > 0 && !toolCall && looksLikeToolCallMarkup(fullContent)) {
                const failure = resetRemoteSession(session);
                respondError(502, {
                    message: 'DeepSeek 在一次修复尝试后仍返回格式错误的工具调用标记',
                    type: 'malformed_tool_call',
                    agent: agentId,
                    failed_session_id: failure.failedSessionId,
                    message_count: failure.failedMessageCount,
                    history_length: agentSession.history.length,
                    account: failure.accountId,
                    prompt_compacted: promptCompacted,
                    model: requestedModel,
                    real_model: resolveModelConfig(requestedModel).real_model,
                });
                return;
            }

            // 检查本轮工具结果是否包含截图路径。
            // 如果包含，且响应中尚无 MEDIA:，就注入它，以便网关
            // 把文件投递到 Telegram。
            if (!toolCall && !fullContent.includes('MEDIA:')) {
                const screenshotPaths = extractScreenshotPaths(messages);
                if (screenshotPaths.length > 0) {
                    fullContent += '\n\n' + screenshotPaths.join('\n');
                    console.log(`${agentTag} 已将 MEDIA 路径注入响应：${screenshotPaths.join(', ')}`);
                }
            }

            if (clientGone) {
                // 答案永远不会到达客户端，因此远程对话
                // 现在包含一个客户端不知道的轮次。
                resetRemoteSession(session);
                console.log(`${agentTag} 客户端在答案发送前已断开连接；正在丢弃该答案`);
                return;
            }
            if (!ephemeral) storeHistory(agentSession, prompt, fullContent, toolCall);
            // 记住远程对话现在包含的内容，这样本对话的下一个请求
            // 只发送其新消息。
            if (session.id) {
                session.sentMessageKeys = plan.keys;
                session.contextKey = contextKey;
            }

            const openaiResponse = toolCall
                ? buildToolCallResponse(toolCall, requestedModel, clientPromptText, reasoningContent)
                : buildTextResponse(fullContent, clientPromptText, requestedModel, reasoningContent, finishReason);

            if (live) live.finish(openaiResponse);
            else sendCompletion(res, apiMode, false, openaiResponse);
            console.log(`${agentTag} ${stream ? '已流式发送' : '已响应'} ${apiMode}（tool=${!!toolCall}，${Date.now() - startTime}ms，${fullContent.length} 字符）`);
        } catch (e) {
            console.log('[DS-API] 错误：', e.message);
            // 如果 DeepSeek 接受了一次补全，远程对话现在可能包含一个
            // 客户端从未见过的轮次。在此之前的错误（PoW、创建对话、
            // 限流）会让对话保持完整，供下一个请求使用。
            const failure = remoteTouched && activeSession && activeSession.id ? resetRemoteSession(activeSession) : null;
            if (clientGone) return;
            // 池耗尽/无认证携带显式状态，这样集成方看到的是
            // 429/503（而不是通用的 500），并能遵循 Retry-After。
            const timedOut = isTimeoutError(e);
            const status = e.status || (timedOut ? 504 : 500);
            const headers = {};
            if (status === 429 && e.retryAfter) headers['Retry-After'] = String(e.retryAfter);
            respondError(status, {
                message: e.message,
                type: e.type || (timedOut ? 'request_timeout' : 'server_error'),
                ...(failure ? {
                    agent: activeAgentId,
                    failed_session_id: failure.failedSessionId,
                    message_count: failure.failedMessageCount,
                    history_length: activeSession.history.length,
                    account: failure.accountId,
                } : {}),
            }, headers);
        } finally {
            if (keepAliveTimer) clearInterval(keepAliveTimer);
            if (lockedSession) lockedSession.busy = false;
            inFlight--;
        }
    });
});

async function runAuthScript() {
    const script = path.join(__dirname, 'scripts', 'deepseek_chrome_auth.js');
    const result = spawnSync(process.execPath, [script], { stdio: 'inherit', env: process.env });
    loadDeepSeekConfig({ fatal: false });
    return result.status === 0 && hasAuthConfig();
}

function printStatus() {
    console.log(`\n${formatWatermark()}`);
    console.log(`认证：${hasAuthConfig() ? '✅ 正常' : '❌ 未找到 deepseek-auth.json'}`);
    console.log(`认证来源：${process.env.DEEPSEEK_AUTH_DIR || DS_CONFIG_PATH}`);
    console.log(`账号：${accounts.length ? accounts.map(a => `${a.id}${a.cooldownUntil > Date.now() ? '（冷却中）' : ''}`).join(', ') : '无'}`);
    console.log(`可用模型：${SUPPORTED_MODEL_IDS.join(', ')}`);
    console.log('不可用/隐藏的别名：' + Object.keys(MODEL_CONFIGS).filter(id => !MODEL_CONFIGS[id].supported).join(', '));
    console.log('功能：GET /v1/model-capabilities');
}

async function showStartupMenu() {
    // wuxigpt 后端无需选择 DeepSeek 账号，直接启动；桥接在请求到来时按需就绪。
    if (IS_WUXIGPT) return true;
    if (isTruthy(process.env.SKIP_ACCOUNT_MENU) || isTruthy(process.env.NON_INTERACTIVE)) {
        // wuxigpt 后端走浏览器桥接，不需要 deepseek-auth.json；deepseek 后端仍强制要求。
        if (!hasAuthConfig()) loadDeepSeekConfig({ fatal: true });
        return true;
    }
    while (true) {
        printStatus();
        console.log('\n=== 菜单 ===');
        console.log(`ForgetMeAI: ${FORGETMEAI_WATERMARK}`);
        console.log('1 - 授权 / 更新 DeepSeek 登录');
        console.log('2 - 导入 auth 文件 / cookies');
        console.log('3 - 显示模型和状态');
        console.log('4 - 启动代理（默认）');
        console.log('5 - 退出');
        let choice = await prompt('请选择（Enter = 4）：');
        if (!choice) choice = '4';
        if (choice === '1') {
            await runAuthScript();
        } else if (choice === '2') {
            spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'auth_import.js')], { stdio: 'inherit', env: process.env });
            loadDeepSeekConfig({ fatal: false });
        } else if (choice === '3') {
            console.log(JSON.stringify(ALL_MODEL_CAPABILITIES, null, 2));
            await prompt('\n按 Enter 返回菜单...');
        } else if (choice === '4') {
            if (!hasAuthConfig()) {
                console.log('需要 deepseek-auth.json。请运行第 1 或第 2 项。');
                continue;
            }
            return true;
        } else if (choice === '5') {
            return false;
        }
    }
}

async function main() {
    printBanner();
    requireProxyApiKey(PROXY_API_KEY, isTruthy(process.env.REQUIRE_PROXY_API_KEY));
    if (!isLoopbackHost(HOST) && !PROXY_API_KEY) {
        console.warn(`[DS-API] 警告：HOST=${HOST} 在无认证的情况下暴露了代理。请设置 PROXY_API_KEY 或绑定到 127.0.0.1。`);
    }
    const shouldStart = await showStartupMenu();
    if (!shouldStart) process.exit(0);
    // wuxigpt 后端：开机即拉起桥接，便于插件一上来就能连上 /poll、/status 立即可用。
    if (IS_WUXIGPT) {
        const { getBridge, HOST: BH, PORT: BP, CHAT_URL: BU } = require('./lib/wuxigpt_bridge');
        try {
            await getBridge().ensureStarted();
            console.log(`[DS-API] wuxigpt 桥接已监听 http://${BH}:${BP}（驱动 ${BU}）`);
        } catch (e) {
            console.error(`[DS-API] 致命错误：wuxigpt 桥接端口 ${BP} 启动失败（可能已被占用）：${e.message}`);
            process.exit(1);
        }
    }
    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') console.error(`[DS-API] 致命错误：端口 ${PORT} 已被占用。请设置 PORT=<其他> 或停止另一个实例。`);
        else console.error('[DS-API] 服务器错误：', err);
        process.exit(1);
    });
    // 定期淘汰空闲会话（已 unref，因此它永远不会让进程保持存活）。
    setInterval(sweepIdleSessions, 10 * 60 * 1000).unref();
    server.listen(PORT, HOST, () => {
        console.log(`[DS-API] 服务器运行于 http://${HOST}:${PORT}（已启用多 agent 会话）`);
        console.log(`[DS-API] ${formatWatermark()}`);
        console.log('[DS-API] POST /v1/chat/completions (OpenAI Chat Completions, stream=true|false)');
        console.log('[DS-API] POST /v1/messages — 面向 Claude Code 的 Anthropic Messages 兼容层');
        console.log('[DS-API] POST /v1/responses — OpenAI Responses API 兼容层');
        console.log('[DS-API] GET  /v1/models — 受支持的 OpenAI 兼容模型');
        console.log('[DS-API] GET  /v1/model-capabilities — 真实模型映射和功能');
        console.log('[DS-API] GET  /v1/sessions — 列出活跃的 agent 会话');
        console.log('[DS-API] POST /reset-session?agent=<id> — 重置 agent 会话');
        console.log('[DS-API] POST /reset-session?agent=all — 重置所有会话');
    });
}

if (require.main === module) {
    // 不要让偶然的 rejection/throw 静默地拖垮整个代理。
    process.on('unhandledRejection', (reason) => console.error('[DS-API] unhandledRejection:', reason));
    process.on('uncaughtException', (err) => console.error('[DS-API] uncaughtException:', err));
    // 优雅关闭：停止接受、排空，然后退出（10 秒后强制退出）。
    const shutdown = (sig) => {
        console.log(`[DS-API] 已收到 ${sig} — 正在关闭…`);
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 10000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    main().catch(err => { console.error('[DS-API] 致命错误：', err); process.exit(1); });
}

module.exports = {
    __test: {
        isAssistantOutputFragment,
        isReasoningFragment,
        isDeepSeekModelErrorEvent,
        createUpstreamHttpError,
        rebuildFragmentText,
        applyResponsePatchOperations,
        compactToolSchema,
        formatToolDefinitions,
        parseToolCall,
        parseDsmlToolCall,
        looksLikeToolCallMarkup,
        truncatePromptMiddle,
        hasExplicitConversationHistory,
        buildRecoveryHistoryPrefix,
        buildBoundedPrompt,
        buildRetryPrompt,
        isContinuationRecoverySafe,
        isContextTooLongError,
        normalizeRetryResponse,
        classifyRecoveryFailure,
        isTimeoutError,
        formatMessages,
        formatConversation,
        formatToolReminder,
        conversationMessageKey,
        planSessionTurn,
        buildDeltaPrompt,
        hashText,
        repairJsonText,
        parseJsonLenient,
        sanitizeContent,
        normalizeMessageContent,
        normalizeApiParams,
        extractScreenshotPaths,
        collectImages,
        uploadedFileCache,
        isRateLimitError,
        imageUploadEnabled,
        loadDotEnv,
        MODEL_CONFIGS,
        SUPPORTED_MODEL_IDS,
        resolveModelConfig,
        server,
        createSession,
        resetRemoteSession,
        prepareSessionForPrompt,
        sweepIdleSessions,
        sessions,
        accounts,
        selectAccountForSession,
        isProxyAuthorized,
        buildBaseHeaders,
        loadProxyApiKey,
        requireProxyApiKey,
        isLoopbackHost,
        normalizeOrigin,
        isBrowserOriginAllowed,
        setCorsResponseHeaders,
        markContextCompacted,
        CONTEXT_COMPACTED_HEADER,
        sendAnthropicStream,
        sendResponsesStream,
        sendOpenAIStream,
    },
};
