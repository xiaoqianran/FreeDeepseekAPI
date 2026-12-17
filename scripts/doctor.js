#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { loadDotEnv } = require('../lib/env');

const ROOT = path.resolve(__dirname, '..');
if (require.main === module) loadDotEnv(path.join(ROOT, '.env'));
const DEFAULT_AUTH = process.env.DEEPSEEK_AUTH_PATH || path.join(ROOT, 'deepseek-auth.json');

function isTruthy(v) { return /^(1|true|yes|on)$/i.test(String(v || '')); }
function argHas(args, ...names) { return args.some(a => names.includes(a)); }
function authPaths() {
  if (process.env.DEEPSEEK_AUTH_DIR) {
    return fs.readdirSync(process.env.DEEPSEEK_AUTH_DIR)
      .filter(f => f.endsWith('.json'))
      .sort()
      .map(f => path.join(process.env.DEEPSEEK_AUTH_DIR, f));
  }
  if (process.env.DEEPSEEK_AUTH_PATH && process.env.DEEPSEEK_AUTH_PATH.includes(',')) {
    return process.env.DEEPSEEK_AUTH_PATH.split(',').map(s => s.trim()).filter(Boolean);
  }
  return [DEFAULT_AUTH];
}
function checkAuthFile(file) {
  const issues = [];
  let auth = null;
  if (!fs.existsSync(file)) return { file, ok: false, issues: ['auth 文件缺失'], auth: null };
  try { auth = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { file, ok: false, issues: [`JSON 无效：${e.message}`], auth: null }; }
  if (!auth.token) issues.push('缺少 token');
  if (!auth.cookie) issues.push('缺少 cookie');
  if (!auth.wasmUrl) issues.push('缺少 wasmUrl');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) issues.push(`权限过宽：${mode.toString(8)}（请运行：chmod 600 ${file}）`);
  }
  return { file, ok: issues.length === 0, issues, auth };
}
async function liveCheck(auth) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 Chrome/149.0.0.0 Safari/537.36',
    'x-client-platform': 'web',
    'x-client-version': '2.0.0',
    'x-client-locale': 'ru',
    'x-client-timezone-offset': '14400',
    'x-app-version': '2.0.0',
    'Authorization': `Bearer ${auth.token || ''}`,
    'x-hif-dliq': auth.hif_dliq || '',
    'x-hif-leim': auth.hif_leim || '',
    'Origin': 'https://chat.deepseek.com',
    'Referer': 'https://chat.deepseek.com/',
    'Cookie': auth.cookie || '',
    'Content-Type': 'application/json',
  };
  const checks = [];
  try {
    const base = String(process.env.DEEPSEEK_BASE_URL || 'https://chat.deepseek.com').replace(/\/+$/, '');
    const r = await fetch(`${base}/api/v0/chat/create_pow_challenge`, {
      method: 'POST', headers, body: JSON.stringify({ target_path: '/api/v0/chat/completion' })
    });
    const text = await r.text();
    let challenge = null;
    try { challenge = JSON.parse(text)?.data?.biz_data?.challenge || null; } catch {}
    // 登录过期时仍会返回 200 且 "biz_data" 为 null；只有拿到真实的
    // challenge 才能证明凭证可用。
    checks.push({ name: 'PoW 挑战', ok: r.ok && Boolean(challenge), status: r.status, detail: challenge ? '' : text.substring(0, 120) });
  } catch (e) {
    checks.push({ name: 'PoW 挑战', ok: false, error: e.message });
  }
  return checks;
}
async function main(args = process.argv.slice(2)) {
  const offline = argHas(args, '--offline') || isTruthy(process.env.DOCTOR_OFFLINE);
  console.log('FreeDeepseekAPI 诊断');
  console.log(`Auth 来源：${process.env.DEEPSEEK_AUTH_DIR ? 'DEEPSEEK_AUTH_DIR' : 'DEEPSEEK_AUTH_PATH/默认'}`);
  const results = authPaths().map(checkAuthFile);
  let ok = true;
  for (const r of results) {
    console.log(`\nAuth 文件：${r.file}`);
    if (r.ok) console.log('  ✅ auth 文件看起来正常');
    else {
      ok = false;
      for (const issue of r.issues) console.log(`  ❌ ${issue}`);
    }
    if (!offline && r.auth && r.ok) {
      const checks = await liveCheck(r.auth);
      for (const c of checks) {
        if (c.ok) console.log(`  ✅ 在线检查 ${c.name}：HTTP ${c.status}`);
        else { ok = false; console.log(`  ❌ 在线检查 ${c.name}：${c.error || `HTTP ${c.status}${c.detail ? ` — ${c.detail}` : ''}`}（请运行 npm run auth 或 npm run auth:import）`); }
      }
    }
  }
  console.log('\n会话复用：一个 x-agent-session/user 对应一个 DeepSeek 聊天，直到 TTL/消息上限/出错重置为止。');
  const port = process.env.PORT || 9655;
  const keyHeader = process.env.PROXY_API_KEY || process.env.PROXY_API_KEY_FILE ? ' -H "Authorization: Bearer $PROXY_API_KEY"' : '';
  console.log(`重置：curl -X POST${keyHeader} "http://localhost:${port}/reset-session?agent=all"`);
  console.log('VPS：在服务器上导入 auth，然后运行 NON_INTERACTIVE=1 npm start');
  return ok ? 0 : 2;
}
if (require.main === module) {
  main().then(code => process.exit(code)).catch(e => { console.error('[doctor] 错误：', e.message); process.exit(1); });
}
module.exports = { checkAuthFile, authPaths };
