#!/usr/bin/env node
/**
 * DeepSeek Web API 命令行客户端
 *
 * 用法：node client.js "你的提示词"
 *       node client.js < input.txt
 *
 * Auth 从 deepseek-auth.json 读取（由 `npm run auth` 创建，或取
 * DEEPSEEK_AUTH_PATH 中的第一个文件）。环境变量可覆盖单个字段：
 *   DEEPSEEK_TOKEN        - Auth token
 *   DEEPSEEK_HIF_DLIQ     - x-hif-dliq 请求头
 *   DEEPSEEK_HIF_LEIM     - x-hif-leim 请求头
 *   DEEPSEEK_COOKIE       - Cookie 字符串
 *   DEEPSEEK_WASM_URL     - WASM 求解器 URL
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { solvePOW } = require('./lib/pow');
const { loadDotEnv } = require('./lib/env');

loadDotEnv(path.join(__dirname, '.env'));

const DEFAULT_WASM_URL = 'https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm';
const BASE_URL = String(process.env.DEEPSEEK_BASE_URL || 'https://chat.deepseek.com').replace(/\/+$/, '');

function loadAuthFile() {
    const candidates = [
        String(process.env.DEEPSEEK_AUTH_PATH || '').split(',').map(s => s.trim()).find(Boolean),
        path.join(__dirname, 'deepseek-auth.json'),
        // 旧本地配置的兼容兜底。
        path.join(__dirname, 'auth.json'),
    ].filter(Boolean);
    for (const authPath of candidates) {
        try { return JSON.parse(fs.readFileSync(authPath, 'utf8')); }
        catch (e) { /* 尝试下一个候选路径 */ }
    }
    return {};
}

// 环境变量覆盖单个字段；其余内容（cookies、当前 WASM URL）
// 仍来自 auth 文件。
const AUTH_FILE = loadAuthFile();
const CONFIG = {
    token: process.env.DEEPSEEK_TOKEN || AUTH_FILE.token || '',
    hif_dliq: process.env.DEEPSEEK_HIF_DLIQ || AUTH_FILE.hif_dliq || '',
    hif_leim: process.env.DEEPSEEK_HIF_LEIM || AUTH_FILE.hif_leim || '',
    cookie: process.env.DEEPSEEK_COOKIE || AUTH_FILE.cookie || '',
    wasmUrl: process.env.DEEPSEEK_WASM_URL || AUTH_FILE.wasmUrl || DEFAULT_WASM_URL,
};

if (!CONFIG.token) {
    console.error('错误：尚未设置 DeepSeek auth。请运行 `npm run auth`，或通过环境变量提供 DEEPSEEK_TOKEN/DEEPSEEK_COOKIE。');
    console.error('用法：DEEPSEEK_TOKEN=xxx DEEPSEEK_COOKIE=xxx node client.js "prompt"');
    process.exit(1);
}

const BASE_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    'x-client-platform': 'web', 'x-client-version': '2.0.0',
    'x-client-locale': 'ru', 'x-client-timezone-offset': '14400', 'x-app-version': '2.0.0',
    'Authorization': `Bearer ${CONFIG.token}`,
    'x-hif-dliq': CONFIG.hif_dliq, 'x-hif-leim': CONFIG.hif_leim,
    'Origin': 'https://chat.deepseek.com', 'Referer': 'https://chat.deepseek.com/',
    'Cookie': CONFIG.cookie, 'Content-Type': 'application/json',
};

// solvePOW() 从 lib/pow 导入（编译模块缓存 + WASM 拉取超时），
// 与 server.js 共用。

async function postJson(pathname, body, extraHeaders = {}) {
    const resp = await fetch(`${BASE_URL}${pathname}`, {
        method: 'POST',
        headers: { ...BASE_HEADERS, ...extraHeaders },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 在下方报告 */ }
    if (!resp.ok || !json) {
        throw new Error(`${pathname} 失败：HTTP ${resp.status} ${text.substring(0, 200)}。请运行 npm run doctor；如果 auth 已过期，请运行 npm run auth。`);
    }
    return json;
}

// DeepSeek Web SSE 格式的增量解析器：回答文本以 RESPONSE 片段形式到达
//（路径 response/fragments，随后追加到 response/fragments/-1/content，
// 包括裸的 {"v": "..."} 行）；旧版流使用 response/content。
// THINK 片段（推理过程）不打印。
function createStreamParser(onText) {
    const fragments = [];
    let legacyContent = '';
    let lastPath = null;
    let emitted = 0;
    let error = null;
    const answerText = () => fragments
        .filter(f => f && (f.type === 'RESPONSE' || f.type === 'SEARCH') && typeof f.content === 'string')
        .map(f => f.content)
        .join('') || legacyContent;
    const appendFragments = value => {
        for (const fragment of Array.isArray(value) ? value : [value]) {
            if (fragment && typeof fragment === 'object') fragments.push({ ...fragment });
        }
    };
    return {
        line(raw) {
            const line = raw.replace(/\r$/, '');
            if (!line.startsWith('data:')) return;
            let d;
            try { d = JSON.parse(line.slice(5).trim()); } catch (e) { return; }
            if (!d || typeof d !== 'object') return;
            if (d.type === 'error') error = d.content || 'DeepSeek 返回了错误';
            if (d.p !== undefined) lastPath = d.p;
            if (d.v && typeof d.v === 'object' && d.v.response) {
                if (Array.isArray(d.v.response.fragments)) {
                    fragments.length = 0;
                    appendFragments(d.v.response.fragments);
                }
                if (typeof d.v.response.content === 'string') legacyContent = d.v.response.content;
            } else if (lastPath === 'response/fragments' && d.v !== undefined) {
                appendFragments(d.v);
            } else if (lastPath === 'response' && Array.isArray(d.v)) {
                for (const op of d.v) {
                    if (op && op.p === 'fragments' && op.o === 'APPEND') appendFragments(op.v);
                }
            } else if (lastPath === 'response/fragments/-1/content' && typeof d.v === 'string' && fragments.length) {
                fragments[fragments.length - 1].content = `${fragments[fragments.length - 1].content || ''}${d.v}`;
            } else if (lastPath === 'response/content' && typeof d.v === 'string') {
                legacyContent += d.v;
            }
            const text = answerText();
            if (text.length > emitted) {
                if (onText) onText(text.substring(emitted));
                emitted = text.length;
            }
        },
        result() { return { text: answerText(), error }; },
    };
}

async function askDeepSeek(prompt, onChunk) {
    const chalData = await postJson('/api/v0/chat/create_pow_challenge', { target_path: '/api/v0/chat/completion' });
    const challenge = chalData?.data?.biz_data?.challenge;
    if (!challenge) throw new Error('DeepSeek 未返回 PoW 挑战（auth 已过期或需要验证码）。请运行 npm run auth。');
    const answer = await solvePOW(challenge, CONFIG.wasmUrl);

    const sessData = await postJson('/api/v0/chat_session/create', {});
    const sessionId = sessData?.data?.biz_data?.chat_session?.id || sessData?.data?.biz_data?.id;
    if (!sessionId) throw new Error('DeepSeek 未能创建聊天会话。请运行 npm run doctor。');

    const powB64 = Buffer.from(JSON.stringify({
        algorithm: challenge.algorithm, challenge: challenge.challenge,
        salt: challenge.salt, answer, signature: challenge.signature,
        target_path: '/api/v0/chat/completion'
    })).toString('base64');

    const compResp = await fetch(`${BASE_URL}/api/v0/chat/completion`, {
        method: 'POST',
        headers: { ...BASE_HEADERS, 'X-DS-PoW-Response': powB64 },
        body: JSON.stringify({
            chat_session_id: sessionId,
            parent_message_id: null,
            model_type: 'default',
            prompt, ref_file_ids: [],
            thinking_enabled: false, search_enabled: false,
            action: null, preempt: false,
        })
    });
    if (!compResp.ok) {
        const text = await compResp.text();
        throw new Error(`completion 失败：HTTP ${compResp.status} ${text.substring(0, 200)}`);
    }

    const parser = createStreamParser(onChunk);
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of compResp.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) parser.line(line);
    }
    buffer += decoder.decode();
    if (buffer) parser.line(buffer);
    const { text, error } = parser.result();
    if (!text && error) throw new Error(`DeepSeek: ${error}`);
    return text;
}

function readStdin() {
    // fd 0 在 Windows 上也能用（不像 '/dev/stdin'）；没有管道时为空。
    try { return fs.readFileSync(0, 'utf8').trim(); } catch { return ''; }
}

async function main() {
    const prompt = process.argv.slice(2).join(' ') || readStdin();
    if (!prompt) {
        console.error('用法：node client.js "你的提示词"');
        process.exit(1);
    }

    let fullText = '';
    await askDeepSeek(prompt, (chunk) => {
        process.stdout.write(chunk);
        fullText += chunk;
    });
    process.stdout.write('\n');

    const outFile = path.join(os.tmpdir(), `deepseek_response_${Date.now()}.txt`);
    fs.writeFileSync(outFile, fullText.trim(), { mode: 0o600 });
    console.error(`\n[*] 已保存 ${outFile}`);
}

main().catch(e => {
    console.error(`\n[!] 错误：${e.message}`);
    process.exit(1);
});
