#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { loadDotEnv } = require('../lib/env');

const ROOT = path.resolve(__dirname, '..');
if (require.main === module) loadDotEnv(path.join(ROOT, '.env'));
const DEFAULT_WASM = 'https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm';

// 新登录/刷新后的登录写入到哪里。与 server.js 查找 auth 文件的顺序一致：
// DEEPSEEK_AUTH_DIR 优先，其次 DEEPSEEK_AUTH_PATH（逗号列表取第一项），
// 最后是 ./deepseek-auth.json。逗号列表绝不会被当作单个字面文件名。
function defaultAuthOutputPath(env = process.env, root = ROOT) {
  if (env.DEEPSEEK_AUTH_DIR) return path.join(env.DEEPSEEK_AUTH_DIR, 'deepseek-auth.json');
  const first = String(env.DEEPSEEK_AUTH_PATH || '').split(',').map(s => s.trim()).find(Boolean);
  return first || path.join(root, 'deepseek-auth.json');
}
const DEFAULT_OUT = defaultAuthOutputPath();

function argValue(args, ...names) {
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) return args[i + 1];
    for (const name of names) {
      if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
    }
  }
  return '';
}
function hasArg(args, ...names) { return args.some(a => names.includes(a)); }
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    let answered = false;
    rl.question(question, ans => { answered = true; rl.close(); resolve(ans); });
    // stdin 已关闭/非交互时：直接以空字符串 resolve，而不是挂起或以 0 退出。
    rl.on('close', () => { if (!answered) resolve(''); });
  });
}
function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw);
}
function cookieArrayToHeader(cookies) {
  return cookies
    // 只允许 deepseek.com 及其子域名；绝不接受仿冒域名。
    .filter(c => c && c.name && c.value && /(^|\.)deepseek\.com$/i.test(String(c.domain || '').trim()))
    .map(c => `${String(c.name).trim()}=${String(c.value).trim()}`)
    .filter(Boolean)
    .join('; ');
}
function normalizeCookieInput(input) {
  if (!input) return '';
  if (typeof input === 'string') return input.trim();
  if (Array.isArray(input)) return cookieArrayToHeader(input);
  if (Array.isArray(input.cookies)) return cookieArrayToHeader(input.cookies);
  if (typeof input.cookie === 'string') return input.cookie.trim();
  if (typeof input.cookies === 'string') return input.cookies.trim();
  return '';
}
function normalizeAuth(input, extra = {}) {
  const token = String(input.token || input.access_token || input.accessToken || input.auth_token || extra.token || process.env.DEEPSEEK_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
  const cookie = normalizeCookieInput(input) || extra.cookie || '';
  const auth = {
    token,
    hif_dliq: String(input.hif_dliq || input['x-hif-dliq'] || extra.hif_dliq || ''),
    hif_leim: String(input.hif_leim || input['x-hif-leim'] || extra.hif_leim || ''),
    cookie,
    wasmUrl: String(input.wasmUrl || input.wasm_url || extra.wasmUrl || DEFAULT_WASM),
  };
  // 如果存在登录时捕获的浏览器画像，予以保留。
  const profile = input.profile || extra.profile;
  if (profile && typeof profile === 'object' && !Array.isArray(profile)) auth.profile = profile;
  return auth;
}
function validateAuth(auth) {
  const errors = [];
  if (!auth.token) errors.push('缺少 token');
  if (!auth.cookie) errors.push('缺少 cookie');
  if (!auth.wasmUrl) errors.push('缺少 wasmUrl');
  return errors;
}
function secureWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}
function printHelp() {
  console.log(`FreeDeepseekAPI auth 导入

用法：
  npm run auth:import -- --input ./deepseek-auth.json
  DEEPSEEK_TOKEN="<DeepSeek token>" npm run auth:import -- --input ./cookies.json

选项：
  --input, -i   源 JSON：现成的 deepseek-auth.json 或浏览器 cookie 导出文件
  --output, -o  目标 auth 路径（默认：${DEFAULT_OUT}）

安全：
  对于 cookies.json，请通过 DEEPSEEK_TOKEN 传递 token，不要用 CLI 参数，
  以免它出现在 shell 历史记录/进程列表中。

VPS 流程：
  1) 在家用电脑上：npm run auth
  2) 把 deepseek-auth.json 复制到 VPS
  3) 在 VPS 上：npm run auth:import -- --input ./deepseek-auth.json
  4) 启动：NON_INTERACTIVE=1 npm start`);
}
async function main(argv = process.argv.slice(2)) {
  const tokenArg = argValue(argv, '--token');
  if (tokenArg) {
    console.error('[auth:import] 出于安全拒绝 --token：CLI 参数会泄漏到 shell 历史记录/进程列表中。请改用 DEEPSEEK_TOKEN=... instead.');
    return 2;
  }
  if (hasArg(argv, '--help', '-h')) { printHelp(); return 0; }
  let inputPath = argValue(argv, '--input', '-i');
  const outputPath = path.resolve(argValue(argv, '--output', '-o') || DEFAULT_OUT);
  if (!inputPath) inputPath = await ask('deepseek-auth.json / 浏览器 cookies JSON 的路径：');
  if (!String(inputPath || '').trim()) {
    console.error('[auth:import] 未给出输入文件。请使用 --input <file>。');
    return 2;
  }
  inputPath = path.resolve(inputPath.trim());
  const source = readJson(inputPath);
  const auth = normalizeAuth(source);
  const errors = validateAuth(auth);
  if (errors.length) {
    console.error(`[auth:import] auth 导入无效：${errors.join(', ')}`);
    console.error('[auth:import] 如果导入的是浏览器 cookies，请通过 DEEPSEEK_TOKEN= 传递 token：...');
    return 2;
  }
  secureWriteJson(outputPath, auth);
  console.log(`[auth:import] 已将 auth 导入到 ${outputPath}`);
  console.log(`[auth:import] token：OK（${auth.token.length} 个字符）`);
  console.log(`[auth:import] cookie：OK（${auth.cookie.split(';').filter(Boolean).length} 个 cookie）`);
  if (process.platform !== 'win32') console.log('[auth:import] 权限：0600');
  return 0;
}

if (require.main === module) {
  main().then(code => process.exit(code)).catch(e => { console.error('[auth:import] 错误：', e.message); process.exit(1); });
}
module.exports = { normalizeAuth, validateAuth, secureWriteJson, defaultAuthOutputPath };
