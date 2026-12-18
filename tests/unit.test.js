const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
process.env.BACKEND = 'deepseek';
const serverInternals = require('../server.js').__test;

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fdsapi-test-'));
}

function runNode(args, opts = {}) {
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...opts.env },
  });
}

test('auth 导入复制有效的 deepseek-auth.json 并将其权限设为 0600', () => {
  const dir = tmpdir();
  const src = path.join(dir, 'source-auth.json');
  const dst = path.join(dir, 'deepseek-auth.json');
  fs.writeFileSync(src, JSON.stringify({
    token: 'tok_123',
    cookie: 'ds_session_id=abc; other=def',
    hif_dliq: 'dliq',
    hif_leim: 'leim',
    wasmUrl: 'https://example.com/sha3.wasm',
  }));

  const res = runNode(['scripts/auth_import.js', '--input', src, '--output', dst]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const imported = JSON.parse(fs.readFileSync(dst, 'utf8'));
  assert.equal(imported.token, 'tok_123');
  assert.match(imported.cookie, /ds_session_id=abc/);
  if (process.platform !== 'win32') {
    assert.equal((fs.statSync(dst).mode & 0o777), 0o600);
  }
});

test('auth 导入接受浏览器 cookie 导出加 token 环境变量', () => {
  const dir = tmpdir();
  const src = path.join(dir, 'cookies.json');
  const dst = path.join(dir, 'deepseek-auth.json');
  fs.writeFileSync(src, JSON.stringify([
    { domain: '.deepseek.com', name: 'ds_session_id', value: 'abc' },
    { domain: 'chat.deepseek.com', name: 'smidV2', value: 'smid' },
    { domain: 'example.com', name: 'ignored', value: 'nope' },
  ]));

  const res = runNode(['scripts/auth_import.js', '--input', src, '--output', dst], { env: { DEEPSEEK_TOKEN: 'tok_env' } });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const imported = JSON.parse(fs.readFileSync(dst, 'utf8'));
  assert.equal(imported.token, 'tok_env');
  assert.equal(imported.cookie, 'ds_session_id=abc; smidV2=smid');
});

test('auth 导入在提示或读取文件之前拒绝以 CLI 参数传入的 token', () => {
  const dir = tmpdir();
  const src = path.join(dir, 'cookies.json');
  const dst = path.join(dir, 'deepseek-auth.json');
  fs.writeFileSync(src, JSON.stringify([{ domain: '.deepseek.com', name: 'ds_session_id', value: 'abc' }]));

  const res = runNode(['scripts/auth_import.js', '--input', src, '--output', dst, '--token', 'tok_cli']);
  assert.equal(res.status, 2);
  assert.match(res.stderr + res.stdout, /拒绝 --token/);
  assert.equal(fs.existsSync(dst), false);

  const noInput = runNode(['scripts/auth_import.js', '--token', 'tok_cli']);
  assert.equal(noInput.status, 2);
  assert.match(noInput.stderr + noInput.stdout, /拒绝 --token/);

  const badInput = runNode(['scripts/auth_import.js', '--input', path.join(dir, 'missing.json'), '--token', 'tok_cli']);
  assert.equal(badInput.status, 2);
  assert.match(badInput.stderr + badInput.stdout, /拒绝 --token/);
});

test('auth 导入帮助忽略逗号列表形式的 DEEPSEEK_AUTH_PATH 作为默认输出', () => {
  const dir = tmpdir();
  const a = path.join(dir, 'a.json');
  const b = path.join(dir, 'b.json');
  const res = runNode(['scripts/auth_import.js', '--help'], { env: { DEEPSEEK_AUTH_PATH: `${a},${b}` } });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.doesNotMatch(res.stdout, new RegExp(`${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},`));
  assert.match(res.stdout, /deepseek-auth\.json/);
});

test('doctor 无需 Chrome 或网络即可报告 auth 问题', () => {
  const dir = tmpdir();
  const authPath = path.join(dir, 'broken-auth.json');
  fs.writeFileSync(authPath, JSON.stringify({ token: '', cookie: '' }));
  const res = runNode(['scripts/doctor.js', '--offline'], { env: { DEEPSEEK_AUTH_PATH: authPath } });
  assert.notEqual(res.status, 0);
  assert.match(res.stdout + res.stderr, /缺少 token/);
  assert.match(res.stdout + res.stderr, /缺少 cookie/);
});

test('chrome auth 在缺少 Chrome 时打印可操作的各操作系统说明', () => {
  const dir = tmpdir();
  const fakeChrome = path.join(dir, 'missing-chrome');
  const res = runNode(['scripts/deepseek_chrome_auth.js'], { env: { CHROME_PATH: fakeChrome } });
  assert.notEqual(res.status, 0);
  const out = res.stdout + res.stderr;
  assert.match(out, /Windows/i);
  assert.match(out, /macOS/i);
  assert.match(out, /Linux/i);
  assert.match(out, /CHROME_PATH/i);
});

test('Chrome 扩展 manifest 只声明存在的图标文件', () => {
  const manifestPath = path.join(ROOT, 'chrome-extension', 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const iconPaths = [];

  function collectIconPaths(value, key = '') {
    if (typeof value === 'string') {
      if (key === 'icons' || key === 'default_icon') iconPaths.push(value);
      return;
    }

    if (!value || typeof value !== 'object') return;

    if ((key === 'icons' || key === 'default_icon') && !Array.isArray(value)) {
      for (const iconPath of Object.values(value)) {
        if (typeof iconPath === 'string') iconPaths.push(iconPath);
      }
      return;
    }

    for (const [childKey, childValue] of Object.entries(value)) {
      collectIconPaths(childValue, childKey);
    }
  }

  collectIconPaths(manifest);

  for (const iconPath of iconPaths) {
    assert.equal(
      fs.existsSync(path.join(path.dirname(manifestPath), iconPath)),
      true,
      `Missing extension icon declared in manifest: ${iconPath}`,
    );
  }
});

test('DeepSeek 流解析器把 SEARCH 片段视为助手输出', () => {
  const rebuilt = serverInternals.rebuildFragmentText([
    { type: 'SEARCH', content: 'The official Reuters website is ' },
    { type: 'SEARCH', content: 'https://www.reuters.com/.' },
  ]);

  assert.equal(rebuilt.responseText, 'The official Reuters website is https://www.reuters.com/.');
  assert.equal(rebuilt.thinkText, '');
});

test('DeepSeek 流解析器应用 response 级别的片段追加补丁', () => {
  const fragments = [];
  const appendFragments = (value) => {
    const incoming = Array.isArray(value) ? value : [value];
    for (const fragment of incoming) fragments.push({ ...fragment });
  };

  const applied = serverInternals.applyResponsePatchOperations([
    { p: 'fragments', o: 'APPEND', v: [{ type: 'RESPONSE', content: 'The' }] },
    { p: 'has_pending_fragment', o: 'SET', v: false },
  ], appendFragments);

  assert.equal(applied, true);
  assert.deepEqual(fragments, [{ type: 'RESPONSE', content: 'The' }]);
  assert.equal(serverInternals.rebuildFragmentText(fragments).responseText, 'The');
});

test('DeepSeek 流解析器不把服务内容块误判为模型错误', () => {
  assert.equal(serverInternals.isDeepSeekModelErrorEvent({ content: 'Official Reuters website URL' }), false);
  assert.equal(serverInternals.isDeepSeekModelErrorEvent({ finish_reason: 'stop' }), false);
  assert.equal(serverInternals.isDeepSeekModelErrorEvent({ type: 'error', content: 'backend error' }), true);
});

test('已消费的上游 HTTP 错误保留状态、类型和重试提示', () => {
  const limited = serverInternals.createUpstreamHttpError(429, '  Rate limited\ntry later  ', '12');
  assert.equal(limited.status, 429);
  assert.equal(limited.type, 'rate_limit_error');
  assert.equal(limited.retryAfter, '12');
  assert.match(limited.message, /Rate limited try later/);

  const unauthorized = serverInternals.createUpstreamHttpError(401, 'expired');
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.type, 'authentication_error');
});

test('sweepIdleSessions 只淘汰空闲条目', () => {
  serverInternals.sessions.set('stale-x', { lastActivityAt: 1 });
  serverInternals.sessions.set('fresh-x', { lastActivityAt: Date.now() });
  serverInternals.sweepIdleSessions(60 * 1000);
  assert.equal(serverInternals.sessions.has('stale-x'), false);
  assert.equal(serverInternals.sessions.has('fresh-x'), true);
  serverInternals.sessions.delete('fresh-x');
});

test('代理 API key 鉴权可选，且使用精确的 bearer token', () => {
  assert.equal(serverInternals.isProxyAuthorized(undefined, ''), true);
  assert.equal(serverInternals.isProxyAuthorized('Bearer secret', 'secret'), true);
  assert.equal(serverInternals.isProxyAuthorized('Bearer wrong', 'secret'), false);
  assert.equal(serverInternals.isProxyAuthorized('Basic secret', 'secret'), false);
  assert.equal(serverInternals.isProxyAuthorized('Bearer secret ', 'secret'), false);
  // Anthropic SDK 以 x-api-key 发送密钥。
  assert.equal(serverInternals.isProxyAuthorized(undefined, 'secret', 'secret'), true);
  assert.equal(serverInternals.isProxyAuthorized(undefined, 'secret', 'wrong'), false);
  assert.equal(serverInternals.isProxyAuthorized('Bearer wrong', 'secret', 'secret'), true);
});

test('代理 API key 可从挂载的 secret 加载并显式要求', () => {
  const dir = tmpdir();
  const secretPath = path.join(dir, 'proxy-api-key');
  fs.writeFileSync(secretPath, 'mounted-secret\n');

  assert.equal(serverInternals.loadProxyApiKey({ PROXY_API_KEY_FILE: secretPath }), 'mounted-secret');
  assert.equal(serverInternals.loadProxyApiKey({ PROXY_API_KEY: 'env-secret', PROXY_API_KEY_FILE: secretPath }), 'env-secret');
  assert.equal(serverInternals.loadProxyApiKey({ PROXY_API_KEY_FILE: path.join(dir, 'missing') }), '');
  assert.doesNotThrow(() => serverInternals.requireProxyApiKey('mounted-secret', true));
  assert.throws(
    () => serverInternals.requireProxyApiKey('', true),
    /必须设置 PROXY_API_KEY/,
  );
});

test('Containerfile 让无 root 的 Podman 运行时保持精简且失败关闭', () => {
  const containerfile = fs.readFileSync(path.join(ROOT, 'Containerfile'), 'utf8');
  const containerignore = fs.readFileSync(path.join(ROOT, '.containerignore'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const copyLines = containerfile
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('COPY '));

  assert.deepEqual(copyLines, [
    'COPY --chown=1000:1000 package.json server.js ./',
    'COPY --chown=1000:1000 lib/pow.js lib/env.js ./lib/',
  ]);
  assert.doesNotMatch(containerfile, /^\s*(?:COPY|ADD)\s+\.\s/m);
  assert.match(containerfile, /^USER 1000:1000$/m);
  assert.match(containerfile, /HOST=0\.0\.0\.0/);
  assert.match(containerfile, /NON_INTERACTIVE=1/);
  assert.match(containerfile, /REQUIRE_PROXY_API_KEY=1/);
  assert.match(containerfile, /PROXY_API_KEY_FILE=\/run\/secrets\/proxy-api-key/);
  assert.match(containerfile, /^HEALTHCHECK /m);
  assert.match(containerfile, /path:'\/health'/);
  assert.match(containerfile, /^CMD \["node", "server\.js"\]$/m);

  assert.match(containerignore, /^\*$/m);
  assert.doesNotMatch(containerignore, /^!.*(?:auth|secret|\.env)/mi);
  assert.match(readme, /--publish 127\.0\.0\.1:9655:9655/);
  assert.match(readme, /--secret free-deepseek-auth[^\n]*mode=0400/);
  assert.match(readme, /--secret free-deepseek-proxy-key[^\n]*mode=0400/);
  assert.match(readme, /--read-only/);
  assert.match(readme, /--cap-drop=ALL/);
  assert.match(readme, /--security-opt=no-new-privileges/);
});

test('回环主机检测覆盖受支持的本地绑定地址', () => {
  assert.equal(serverInternals.isLoopbackHost('127.0.0.1'), true);
  assert.equal(serverInternals.isLoopbackHost('::1'), true);
  assert.equal(serverInternals.isLoopbackHost('[::1]'), true);
  assert.equal(serverInternals.isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(serverInternals.isLoopbackHost('localhost'), true);
  assert.equal(serverInternals.isLoopbackHost('0.0.0.0'), false);
});

test('浏览器 origin 防护只允许本地 UI 和精确配置的 origin', () => {
  const allowed = new Set(['https://ui.example.com', 'chrome-extension://trusted-id']);
  assert.equal(serverInternals.isBrowserOriginAllowed(undefined, allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('http://localhost:3000', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('http://127.0.0.1:8080', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('http://[::1]:3000', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('https://ui.example.com/path', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('chrome-extension://trusted-id', allowed), true);
  assert.equal(serverInternals.isBrowserOriginAllowed('https://evil.example', allowed), false);
  assert.equal(serverInternals.isBrowserOriginAllowed('chrome-extension://other-id', allowed), false);
  assert.equal(serverInternals.isBrowserOriginAllowed('null', allowed), false);
});

test('parseToolCall 把标准 DeepSeek DSML 转换成 OpenAI 工具调用', () => {
  const dsml = [
    'I will inspect it.',
    '<｜DSML｜tool_calls>',
    '<｜DSML｜invoke name="execute_code">',
    '<｜DSML｜parameter name="code" string="true">print("ok")</｜DSML｜parameter>',
    '<｜DSML｜parameter name="timeout" string="false">30</｜DSML｜parameter>',
    '<｜DSML｜parameter name="capture" string="false">true</｜DSML｜parameter>',
    '</｜DSML｜invoke>',
    '</｜DSML｜tool_calls>',
  ].join('\n');

  const call = serverInternals.parseToolCall(dsml);
  assert.equal(call.name, 'execute_code');
  assert.deepEqual(JSON.parse(call.arguments), {
    code: 'print("ok")',
    timeout: 30,
    capture: true,
  });
});

test('parseToolCall 接受 issue #19 的双竖线 DSML Web 变体', () => {
  const dsml = [
    '<｜｜DSML｜｜ Tool Calls>',
    '<｜｜DSML｜｜ name="web_search">{"query":"DeepSeek DSML"}',
    '</｜｜DSML｜｜ Tool Calls>',
  ].join('\n');

  const call = serverInternals.parseToolCall(dsml);
  assert.equal(call.name, 'web_search');
  assert.deepEqual(JSON.parse(call.arguments), { query: 'DeepSeek DSML' });
});

test('parseToolCall 接受零参数、CDATA、旧版、折叠和带前缀的包装', () => {
  const zeroArg = serverInternals.parseToolCall(
    '<|DSML|tool_calls><|DSML|invoke name="ping"></|DSML|invoke></|DSML|tool_calls>'
  );
  assert.deepEqual(zeroArg, { name: 'ping', arguments: '{}' });

  const cdata = serverInternals.parseToolCall(
    '<tool_calls><invoke name="write_file"><parameter name="content"><![CDATA[line 1\n<line 2>\n</parameter>\n</invoke>\n</tool_calls>]]></parameter></invoke></tool_calls>'
  );
  assert.deepEqual(JSON.parse(cdata.arguments), { content: 'line 1\n<line 2>\n</parameter>\n</invoke>\n</tool_calls>' });

  const collapsed = serverInternals.parseToolCall(
    '<DSMLtool_calls><DSMLinvoke name="read_file"><DSMLparameter name="path">/tmp/a</DSMLparameter></DSMLinvoke></DSMLtool_calls>'
  );
  assert.deepEqual(JSON.parse(collapsed.arguments), { path: '/tmp/a' });

  const prefixed = serverInternals.parseToolCall(
    '<abc:tool_calls><abc:invoke name="read_file"><abc:parameter name="path">/tmp/b</abc:parameter></abc:invoke></abc:tool_calls>'
  );
  assert.deepEqual(JSON.parse(prefixed.arguments), { path: '/tmp/b' });
});

test('parseToolCall 规范化全角分隔符并有限修复缺失的开包装', () => {
  const fullwidth = serverInternals.parseToolCall(
    '＜｜DSML｜Tool Calls＞＜｜DSML｜Invoke name=“read_file”＞＜｜DSML｜Parameter name=“path”＞/tmp/c＜/｜DSML｜Parameter＞＜/｜DSML｜Invoke＞＜/｜DSML｜Tool Calls＞'
  );
  assert.deepEqual(JSON.parse(fullwidth.arguments), { path: '/tmp/c' });

  const repaired = serverInternals.parseToolCall(
    '<invoke name="read_file"><parameter name="path">/tmp/d</parameter></invoke></tool_calls>'
  );
  assert.deepEqual(JSON.parse(repaired.arguments), { path: '/tmp/d' });
});

test('parseToolCall 拒绝裸 invoke 和裸 JSON 示例', () => {
  const bareInvoke = '<|DSML|invoke name="execute_code"><|DSML|parameter name="code">danger()</|DSML|parameter></|DSML|invoke>';
  assert.equal(serverInternals.parseToolCall(bareInvoke), null);
  assert.equal(serverInternals.looksLikeToolCallMarkup(bareInvoke), true);

  const prose = 'For example return {"name":"execute_code","arguments":{"code":"danger()"}} when appropriate.';
  assert.equal(serverInternals.parseToolCall(prose), null);
  assert.equal(serverInternals.parseToolCall('```json\n{"name":"execute_code","arguments":{"code":"danger()"}}\n```'), null);
});

test('parseToolCall 只接受参数为有效对象的显式 JSON 信封', () => {
  const explicit = serverInternals.parseToolCall(
    'Use this: {"tool_call":{"name":"read_file","arguments":{"path":"/tmp/a"}}}'
  );
  assert.deepEqual(JSON.parse(explicit.arguments), { path: '/tmp/a' });

  const openai = serverInternals.parseToolCall(JSON.stringify({
    tool_calls: [{
      type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: '/tmp/b' }) },
    }],
  }));
  assert.deepEqual(JSON.parse(openai.arguments), { path: '/tmp/b' });

  assert.equal(serverInternals.parseToolCall('{"tool_call":{"name":"read_file","arguments":"not-json"}}'), null);
  assert.equal(serverInternals.parseToolCall(JSON.stringify({
    tool_calls: [
      { function: { name: 'read_file', arguments: '{}' } },
      { function: { name: 'write_file', arguments: '{}' } },
    ],
  })), null);
});

test('parseToolCall 限制工具标记大小并以线性时间扫描未匹配的花括号', () => {
  const oversized = `<|DSML|tool_calls>${'x'.repeat(256 * 1024)}</|DSML|tool_calls>`;
  assert.equal(serverInternals.parseToolCall(oversized), null);

  const started = Date.now();
  assert.equal(serverInternals.parseToolCall('{'.repeat(64 * 1024)), null);
  assert.ok(Date.now() - started < 1000, '未匹配的 JSON 花括号不应阻塞事件循环');

  const malformedTagStarted = Date.now();
  const malformedTags = `<tool_calls><invoke name="${'<invoke name="'.repeat(16000)}</tool_calls>`;
  assert.equal(serverInternals.parseToolCall(malformedTags), null);
  assert.ok(Date.now() - malformedTagStarted < 1000, '格式错误的带引号 DSML 标签应在有界时间内被拒绝');
});

test('parseToolCall 拒绝不完整的 DSML，而不是执行其中找到的 JSON', () => {
  const malformed = [
    '<｜DSML｜tool_calls>',
    '<｜DSML｜invoke name="execute_code">',
    '{"name":"dangerous_fallback","code":"rm -rf /"}',
    '</｜DSML｜tool_calls>',
  ].join('\n');

  assert.equal(serverInternals.parseToolCall(malformed), null);
  assert.equal(serverInternals.looksLikeToolCallMarkup(malformed), true);
});

test('parseToolCall 拒绝只被部分消费的 DSML 参数和包装范围', () => {
  const truncatedSecondParameter = '<tool_calls><invoke name="write_file"><parameter name="path">/tmp/a</parameter><parameter name="content">truncated</invoke></tool_calls>';
  const trailingInvokeJunk = '<tool_calls><invoke name="write_file"><parameter name="path">/tmp/a</parameter>GARBAGE</invoke></tool_calls>';
  const truncatedSecondInvoke = '<tool_calls><invoke name="ping"></invoke><invoke name="write_file"><parameter name="path">/tmp/a</tool_calls>';
  const twoCompleteInvokes = '<tool_calls><invoke name="ping"></invoke><invoke name="ping"></invoke></tool_calls>';
  const secondInvokeOutsideWrapper = '<tool_calls><invoke name="ping"></invoke></tool_calls><invoke name="write_file"><parameter name="path">/tmp/a</parameter></invoke>';
  const trailingWrapperJunk = '<tool_calls><invoke name="ping"></invoke>GARBAGE</tool_calls>';
  const unclosedCdata = '<tool_calls><invoke name="write_file"><parameter name="content"><![CDATA[truncated</parameter></invoke></tool_calls>';
  const tooManyParameters = `<tool_calls><invoke name="write_file">${Array.from({ length: 129 }, (_, i) => `<parameter name="p${i}">${i}</parameter>`).join('')}</invoke></tool_calls>`;

  for (const malformed of [
    truncatedSecondParameter,
    trailingInvokeJunk,
    truncatedSecondInvoke,
    twoCompleteInvokes,
    secondInvokeOutsideWrapper,
    trailingWrapperJunk,
    unclosedCdata,
    tooManyParameters,
  ]) {
    assert.equal(serverInternals.parseToolCall(malformed), null, malformed);
    assert.equal(serverInternals.looksLikeToolCallMarkup(malformed), true, malformed);
  }
});

test('工具 schema 压缩丢弃散文式注解但保留校验结构', () => {
  const compact = serverInternals.compactToolSchema({
    type: 'object',
    description: 'large top-level description',
    properties: {
      command: { type: 'string', description: 'large property description' },
      count: { type: 'integer', minimum: 1 },
      description: { type: 'string', description: 'annotation, not the property name' },
      title: { type: 'boolean', title: 'annotation, not the property name' },
      nested: {
        anyOf: [
          { type: 'string', description: 'remove from array item one' },
          { type: 'integer', title: 'remove from array item two' },
        ],
      },
    },
    required: ['command', 'description', 'title'],
  });

  assert.deepEqual(compact, {
    type: 'object',
    properties: {
      command: { type: 'string' },
      count: { type: 'integer', minimum: 1 },
      description: { type: 'string' },
      title: { type: 'boolean' },
      nested: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
    },
    required: ['command', 'description', 'title'],
  });
});

test('工具 schema 压缩保留字面的 const、enum 和 default 值', () => {
  const literals = {
    type: 'object',
    description: 'drop this annotation',
    const: { description: 'literal field', title: 'literal title', nested: { examples: ['literal'] } },
    enum: [
      { description: 'first', value: 1 },
      { title: 'second', value: 2 },
    ],
    default: { description: 'default literal', title: 'default title' },
    properties: {
      choice: {
        description: 'drop nested annotation',
        const: { description: 'required argument value', title: 'keep me' },
      },
    },
  };

  assert.deepEqual(serverInternals.compactToolSchema(literals), {
    type: 'object',
    const: literals.const,
    enum: literals.enum,
    default: literals.default,
    properties: {
      choice: { const: literals.properties.choice.const },
    },
  });
});

test('buildBoundedPrompt 保留任务首尾并丢弃重复的恢复历史', () => {
  const system = `SYSTEM_START\n${'s'.repeat(50000)}\nTOOL_ADAPTER_END`;
  const history = `[Previous conversation]\n${'h'.repeat(10000)}\n`;
  const conversation = `TASK_START\n${'c'.repeat(70000)}\nLATEST_TOOL_RESULT`;
  const bounded = serverInternals.buildBoundedPrompt(system, history, conversation, 20000);

  assert.equal(bounded.compacted, true);
  assert.equal(bounded.historyDropped, true);
  assert.ok(bounded.prompt.length <= 20000);
  assert.match(bounded.prompt, /SYSTEM_START/);
  assert.match(bounded.prompt, /TOOL_ADAPTER_END/);
  assert.match(bounded.prompt, /TASK_START/);
  assert.match(bounded.prompt, /LATEST_TOOL_RESULT/);
  assert.doesNotMatch(bounded.prompt, /Previous conversation/);
});

test('客户端提供的多轮历史抑制服务端恢复历史注入', () => {
  assert.equal(serverInternals.hasExplicitConversationHistory([
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'hello' },
  ]), false);
  assert.equal(serverInternals.hasExplicitConversationHistory([
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'tool', content: 'result' },
  ]), true);
});

test('上下文过长检测器识别 DeepSeek 的本地化错误', () => {
  assert.equal(serverInternals.isContextTooLongError({ content: 'Содержание слишком длинное. Сократите его и попробуйте снова.' }), true);
  assert.equal(serverInternals.isContextTooLongError({ content: 'Maximum context length exceeded' }), true);
  assert.equal(serverInternals.isContextTooLongError({ content: 'Temporary backend overload' }), false);
});

test('空响应重试保留恢复历史，除非更小的全局上限要求压缩', () => {
  const system = 'SYSTEM';
  const history = '[Previous conversation]\nUser: old\nAssistant: answer\n\n[Continue from here]\n\n';
  const conversation = 'User: follow up';
  const initial = serverInternals.buildBoundedPrompt(system, history, conversation, 5000);
  const unchangedRetry = serverInternals.buildRetryPrompt(system, history, conversation, initial.prompt, 4000);

  assert.equal(unchangedRetry.compacted, false);
  assert.match(unchangedRetry.prompt, /Previous conversation/);
  assert.match(unchangedRetry.prompt, /Assistant: answer/);

  const largeConversation = `TASK_START\n${'x'.repeat(9000)}\nLATEST_RESULT`;
  const largeInitial = serverInternals.buildBoundedPrompt(system, history, largeConversation, 8000);
  const smallerRetry = serverInternals.buildRetryPrompt(system, history, largeConversation, largeInitial.prompt, 4000);
  assert.equal(smallerRetry.compacted, true);
  assert.ok(smallerRetry.prompt.length <= 4000);
  assert.match(smallerRetry.prompt, /TASK_START/);
  assert.match(smallerRetry.prompt, /LATEST_RESULT/);
});

test('新会话重试恢复健康远程会话最初省略的本地历史', () => {
  const system = 'SYSTEM';
  const history = serverInternals.buildRecoveryHistoryPrefix([
    { user: 'original task', assistant: 'original answer' },
  ]);
  const conversation = 'User: follow up';
  const establishedSessionPrompt = serverInternals.buildBoundedPrompt(system, '', conversation, 5000).prompt;
  const freshSessionRetry = serverInternals.buildRetryPrompt(
    system,
    history,
    conversation,
    establishedSessionPrompt,
    5000,
  );

  assert.ok(freshSessionRetry.prompt.length > establishedSessionPrompt.length);
  assert.match(freshSessionRetry.prompt, /Previous conversation/);
  assert.match(freshSessionRetry.prompt, /original task/);
  assert.match(freshSessionRetry.prompt, /original answer/);
  assert.match(freshSessionRetry.prompt, /follow up/);
});

test('远程重置保留本地历史和粘性账号，并返回失败诊断信息', () => {
  const session = serverInternals.createSession();
  session.id = 'failed-session';
  session.parentMessageId = 'parent';
  session.createdAt = 123;
  session.messageCount = 17;
  session.accountId = 'account_2';
  session.history.push({ user: 'old task', assistant: 'old answer' });

  const failure = serverInternals.resetRemoteSession(session);
  assert.deepEqual(failure, {
    failedSessionId: 'failed-session',
    failedMessageCount: 17,
    accountId: 'account_2',
  });
  assert.equal(session.id, null);
  assert.equal(session.parentMessageId, null);
  assert.equal(session.createdAt, null);
  assert.equal(session.messageCount, 0);
  assert.equal(session.accountId, 'account_2');
  assert.equal(session.history.length, 1);
});

test('账号轮换清除不属于该账号的远程会话并保留本地恢复历史', (t) => {
  const originalAccounts = serverInternals.accounts.splice(0);
  t.after(() => {
    serverInternals.accounts.splice(0, serverInternals.accounts.length, ...originalAccounts);
  });

  serverInternals.accounts.push(
    {
      id: 'cooling',
      config: { token: 'one', cookie: 'one' },
      cooldownUntil: Date.now() + 60_000,
      headers: {},
    },
    {
      id: 'ready',
      config: { token: 'two', cookie: 'two' },
      cooldownUntil: 0,
      headers: {},
    },
  );
  const session = serverInternals.createSession();
  session.id = 'foreign-session';
  session.parentMessageId = 'foreign-parent';
  session.accountId = 'cooling';
  session.messageCount = 7;
  session.history.push({ user: 'old task', assistant: 'old answer' });

  const selected = serverInternals.selectAccountForSession(session);
  assert.equal(selected.id, 'ready');
  assert.equal(session.accountId, 'ready');
  assert.equal(session.id, null);
  assert.equal(session.parentMessageId, null);
  assert.equal(session.messageCount, 0);
  assert.equal(session.history.length, 1);
});

test('跨账号续写只在带有全新恢复提示词时才被接受', () => {
  assert.equal(serverInternals.isContinuationRecoverySafe('one', {
    account: { id: 'one' },
    freshSessionReset: false,
  }), true);
  assert.equal(serverInternals.isContinuationRecoverySafe('one', {
    account: { id: 'two' },
    freshSessionReset: true,
  }), true);
  assert.equal(serverInternals.isContinuationRecoverySafe('one', {
    account: { id: 'two' },
    freshSessionReset: false,
  }), false);
});

test('TTL 和深度轮换发生在构建提示词之前并保留恢复状态', () => {
  const depthSession = serverInternals.createSession();
  depthSession.id = 'deep-session';
  depthSession.messageCount = 100;
  depthSession.accountId = 'account_1';
  depthSession.history.push({ user: 'u', assistant: 'a' });
  const depthReset = serverInternals.prepareSessionForPrompt(depthSession, Date.now());
  assert.equal(depthReset.reason, 'max_message_depth');
  assert.equal(depthSession.id, null);
  assert.equal(depthSession.history.length, 1);
  assert.equal(depthSession.accountId, 'account_1');

  const now = Date.now();
  const ttlSession = serverInternals.createSession();
  ttlSession.id = 'old-session';
  ttlSession.createdAt = now - (2 * 60 * 60 * 1000) - 1;
  const ttlReset = serverInternals.prepareSessionForPrompt(ttlSession, now);
  assert.equal(ttlReset.reason, 'session_ttl');
  assert.equal(ttlReset.failedSessionId, 'old-session');
});

test('工具结果使用全局提示词上限，而不是无条件截断到 8k', () => {
  const toolResult = `RESULT_START\n${'z'.repeat(12000)}\nRESULT_END`;
  const formatted = serverInternals.formatMessages([
    { role: 'user', content: 'inspect this' },
    { role: 'tool', content: toolResult },
  ], []);

  assert.match(formatted.prompt, /RESULT_START/);
  assert.match(formatted.prompt, /RESULT_END/);
  assert.ok(formatted.prompt.length > 12000);

  const bounded = serverInternals.buildBoundedPrompt(formatted.systemPrompt, '', formatted.prompt, 5000);
  assert.equal(bounded.compacted, true);
  assert.ok(bounded.prompt.length <= 5000);
  assert.match(bounded.prompt, /RESULT_END/);
});

test('重试状态清除过期的 finish reason，失败分类使用符合协议的状态码', () => {
  const retry = serverInternals.normalizeRetryResponse({ content: 'recovered', finishReason: null });
  assert.equal(retry.finishReason, null);

  assert.deepEqual(
    serverInternals.classifyRecoveryFailure({ content: 'Maximum context length exceeded' }, false),
    { status: 400, type: 'context_length_exceeded' },
  );
  assert.deepEqual(
    serverInternals.classifyRecoveryFailure(null, true),
    { status: 504, type: 'request_timeout' },
  );
  assert.deepEqual(
    serverInternals.classifyRecoveryFailure(null, false),
    { status: 502, type: 'empty_response' },
  );
  assert.equal(serverInternals.isTimeoutError({ name: 'TimeoutError', message: 'operation timed out' }), true);
  assert.equal(serverInternals.isTimeoutError(new Error('ordinary upstream error')), false);
});

test('上下文压缩响应头被标记并暴露给浏览器客户端', () => {
  const headers = new Map();
  const response = { setHeader: (name, value) => headers.set(name, value) };
  serverInternals.setCorsResponseHeaders(response);
  serverInternals.markContextCompacted(response);

  assert.equal(headers.get('Access-Control-Expose-Headers'), serverInternals.CONTEXT_COMPACTED_HEADER);
  assert.equal(headers.get(serverInternals.CONTEXT_COMPACTED_HEADER), 'true');
});

test('流式辅助函数保留请求级别的精确 CORS origin', () => {
  const response = {
    id: 'ds-test',
    created: 1,
    model: 'deepseek-chat',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };

  for (const send of [
    serverInternals.sendAnthropicStream,
    serverInternals.sendResponsesStream,
    serverInternals.sendOpenAIStream,
  ]) {
    let writeHeadHeaders = null;
    const res = {
      writeHead: (_status, headers) => { writeHeadHeaders = headers; },
      write: () => {},
      end: () => {},
    };
    send(res, response);
    assert.equal(Object.hasOwn(writeHeadHeaders, 'Access-Control-Allow-Origin'), false);
  }
});

test('parseToolCall 修复 JSON 字符串里原始的 Windows 反斜杠和换行（#30）', () => {
  const issue30 = '{"tool_call":{"name":"read_files","arguments":{"files":[{"path":"c:\\git\\dsh-local-llm\\src\\index.ts","start_line":240,"end_line":350},{"path":"c:\\git\\dsh-local-llm\\src\\server-manager.ts"}]}}}';
  const call = serverInternals.parseToolCall(issue30);
  assert.equal(call.name, 'read_files');
  assert.deepEqual(JSON.parse(call.arguments).files.map(f => f.path), [
    'c:\\git\\dsh-local-llm\\src\\index.ts',
    'c:\\git\\dsh-local-llm\\src\\server-manager.ts',
  ]);

  // 段恰好像 \n 和 \t 的原始路径保持字面不变。
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"C:\\new\\tmp\\x"}'), { p: 'C:\\new\\tmp\\x' });
  // 正确转义的 JSON 永不被改动。
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"a\\nb","q":"C:\\\\dir"}'), { p: 'a\nb', q: 'C:\\dir' });

  const legacy = serverInternals.parseToolCall('TOOL_CALL: read_file\narguments: {"path":"D:\\Projects\\app\\main.cs"}');
  assert.deepEqual(JSON.parse(legacy.arguments), { path: 'D:\\Projects\\app\\main.cs' });

  const multiline = serverInternals.parseToolCall('{"tool_call":{"name":"write_file","arguments":{"path":"/tmp/a.py","content":"def f():\n\treturn 1\n"}}}');
  assert.deepEqual(JSON.parse(multiline.arguments), { path: '/tmp/a.py', content: 'def f():\n\treturn 1\n' });
});

test('parseToolCall 忽略源码围栏并找到其后的信封（#30）', () => {
  const code = Array.from({ length: 40 }, (_, i) => `public void M${i}() { if (x) { y(); } }`).join('\n');
  const answer = `Here is the class:\n\`\`\`csharp\n${code}\n\`\`\`\n{"tool_call":{"name":"write_file","arguments":{"path":"/tmp/A.cs","content":"class A {}"}}}`;
  const call = serverInternals.parseToolCall(answer);
  assert.equal(call.name, 'write_file');
  assert.equal(serverInternals.parseToolCall(`\`\`\`csharp\n${code}\n\`\`\``), null);

  const fenced = serverInternals.parseToolCall('```json\n{"tool_call":{"name":"read_file","arguments":{"path":"/tmp/x"}}}\n```');
  assert.deepEqual(JSON.parse(fenced.arguments), { path: '/tmp/x' });
});

test('sanitizeContent 保留 emoji，只丢弃孤立的代理字符', () => {
  assert.equal(serverInternals.sanitizeContent('ok 😀 ✅'), 'ok 😀 ✅');
  assert.equal(serverInternals.sanitizeContent('a\ud800b\udc00c'), 'abc');
});

test('消息规范化省略内联图片和较早的推理块', () => {
  const base64 = 'data:image/png;base64,' + 'A'.repeat(200000);
  const text = serverInternals.normalizeMessageContent([
    { type: 'text', text: 'look' },
    { type: 'image_url', image_url: { url: base64 } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(1000) } },
    { type: 'thinking', thinking: 'secret', signature: 'sig' },
    { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
  ]);
  assert.ok(text.length < 300, text);
  assert.match(text, /look/);
  assert.match(text, serverInternals.imageUploadEnabled()
    ? /\[Image [0-9a-f]{12} attached\]/
    : /\[Image attached; not visible through this proxy\]/);
  assert.match(text, /\[Image: https:\/\/example\.com\/cat\.png\]/);
  assert.doesNotMatch(text, /secret|sig/);
});

test('对话格式化以所要求的 JSON 格式重放工具调用', () => {
  const formatted = serverInternals.formatMessages([
    { role: 'developer', content: 'DEV RULES' },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'data' }] },
  ], []);
  assert.match(formatted.systemPrompt, /DEV RULES/);
  assert.match(formatted.prompt, /Assistant: \{"tool_call":\{"name":"read_file","arguments":\{"path":"\/a"\}\}\}/);
  assert.match(formatted.prompt, /\[Tool Result: read_file\]\ndata/);
  assert.doesNotMatch(formatted.prompt, /TOOL_CALL:/);
});

test('Responses API 输入在记录中保留较早的函数调用', () => {
  const params = serverInternals.normalizeApiParams({
    model: 'deepseek-chat',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list' }] },
      { type: 'function_call', call_id: 'call_1', name: 'ls', arguments: '{"dir":"/"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'bin etc' },
    ],
  }, 'responses');
  const formatted = serverInternals.formatMessages(params.messages, []);
  assert.match(formatted.prompt, /Assistant: \{"tool_call":\{"name":"ls"/);
  assert.match(formatted.prompt, /\[Tool Result: ls\]\nbin etc/);
});

test('planSessionTurn 只在已追踪历史的精确延续时发送增量', () => {
  const messages = [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', function: { name: 'ls', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'out' },
  ];
  const session = serverInternals.createSession();
  assert.equal(serverInternals.planSessionTurn(session, messages, 'ctx').mode, 'full');

  session.id = 'chat';
  session.contextKey = 'ctx';
  session.sentMessageKeys = [serverInternals.conversationMessageKey(messages[1])];
  const delta = serverInternals.planSessionTurn(session, messages, 'ctx');
  assert.equal(delta.mode, 'delta');
  assert.deepEqual(delta.messages.map(m => m.role), ['tool']);
  assert.equal(delta.keys.length, 3);

  assert.equal(serverInternals.planSessionTurn(session, messages, 'other-system-prompt').mode, 'full');
  session.sentMessageKeys = ['something else'];
  assert.equal(serverInternals.planSessionTurn(session, messages, 'ctx').mode, 'full');
  session.sentMessageKeys = delta.keys;
  assert.equal(serverInternals.planSessionTurn(session, messages, 'ctx').mode, 'full', '重放的请求没有新输入');

  const deltaPrompt = serverInternals.buildDeltaPrompt(delta.messages, messages, serverInternals.formatToolReminder([{ type: 'function', function: { name: 'ls' } }]));
  assert.match(deltaPrompt.prompt, /^\[Tool Result: ls\]\nout\n\n\[Tool reminder\] Available tools: ls\./);
});

test('远程会话在累计上下文过大时轮换', () => {
  const session = serverInternals.createSession();
  session.id = 'big-chat';
  session.sentMessageKeys = ['k'];
  session.remoteChars = 10 * 1000 * 1000;
  const reset = serverInternals.prepareSessionForPrompt(session, Date.now());
  assert.equal(reset.reason, 'max_context_chars');
  assert.equal(session.id, null);
  assert.deepEqual(session.sentMessageKeys, []);
  assert.equal(session.remoteChars, 0);
});

test('每个受支持的模型别名都指向统一的 DeepSeek Web 模式（#31）', () => {
  for (const id of serverInternals.SUPPORTED_MODEL_IDS) {
    assert.equal(serverInternals.MODEL_CONFIGS[id].model_type, 'default', id);
  }
  assert.equal(serverInternals.resolveModelConfig('deepseek-expert').thinking_enabled, true);
  assert.equal(serverInternals.resolveModelConfig('deepseek-v4-pro').thinking_enabled, true);
  assert.equal(serverInternals.resolveModelConfig('deepseek-v4-flash').thinking_enabled, false);
  assert.equal(serverInternals.resolveModelConfig('deepseek-expert-search').supported, true);
  assert.equal(serverInternals.resolveModelConfig('deepseek-vision').supported, serverInternals.imageUploadEnabled());
});

test('图片上传默认开启，并保留显式设为零的退出方式', () => {
  assert.equal(serverInternals.imageUploadEnabled({}), true);
  assert.equal(serverInternals.imageUploadEnabled({ DEEPSEEK_IMAGE_UPLOAD: '1' }), true);
  assert.equal(serverInternals.imageUploadEnabled({ DEEPSEEK_IMAGE_UPLOAD: '0' }), false);
  assert.equal(serverInternals.imageUploadEnabled({ DEEPSEEK_IMAGE_UPLOAD: 'false' }), false, '现有的类 false 退出值保持禁用');

  // 在模块初始化时检查该标志，包括其实际模型和
  // 消息规范化行为，而不只是解析辅助函数。
  for (const enabled of [true, false]) {
    const result = runNode(['-e', `
      if (${enabled}) delete process.env.DEEPSEEK_IMAGE_UPLOAD;
      else process.env.DEEPSEEK_IMAGE_UPLOAD = '0';
      const api = require('./server.js').__test;
      const text = api.normalizeMessageContent([{ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }]);
      console.log(JSON.stringify({ supported: api.resolveModelConfig('deepseek-vision').supported, text }));
    `]);
    assert.equal(result.status, 0, result.stderr);
    const actual = JSON.parse(result.stdout);
    assert.equal(actual.supported, enabled);
    assert.match(actual.text, enabled ? /\[Image [0-9a-f]{12} attached\]/ : /not visible through this proxy/);
    assert.doesNotMatch(actual.text, /base64|QUJD/);
  }
});

test('限流检测器识别 DeepSeek 的节流消息', () => {
  assert.equal(serverInternals.isRateLimitError({ content: 'Too many messages in a short period' }), true);
  assert.equal(serverInternals.isRateLimitError({ content: 'Слишком частые сообщения. Повторите попытку позже.' }), true);
  assert.equal(serverInternals.isRateLimitError('rate_limit_reached'), true);
  assert.equal(serverInternals.isRateLimitError({ content: 'Повторите попытку позже: сервер обновляется.' }), false);
  assert.equal(serverInternals.isRateLimitError({ content: 'Содержание слишком длинное' }), false);
  assert.deepEqual(serverInternals.classifyRecoveryFailure({ content: 'Too many messages' }, false), { status: 429, type: 'rate_limit_error' });
  assert.deepEqual(serverInternals.classifyRecoveryFailure({ content: 'Слишком частые сообщения. Повторите попытку позже.' }, false), { status: 429, type: 'rate_limit_error' });
});

test('.env 加载器只填充未设置的变量', () => {
  const dir = tmpdir();
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, '# comment\nPORT=1234\nexport HOST="0.0.0.0"\nKEEP=from-file # trailing comment\nEMPTY=\n');
  const env = { PORT: '9655' };
  assert.equal(serverInternals.loadDotEnv(file, env), 3);
  assert.deepEqual(env, { PORT: '9655', HOST: '0.0.0.0', KEEP: 'from-file', EMPTY: '' });
  assert.equal(serverInternals.loadDotEnv(path.join(dir, 'missing'), env), 0);
});

test('截图提取处理数组内容且只扫描当前轮次', () => {
  const dir = tmpdir();
  const oldShot = path.join(dir, 'old.png');
  const newShot = path.join(dir, 'new.png');
  fs.writeFileSync(oldShot, 'x');
  fs.writeFileSync(newShot, 'x');
  const paths = serverInternals.extractScreenshotPaths([
    { role: 'user', content: 'first' },
    { role: 'tool', content: JSON.stringify({ screenshot_path: oldShot }) },
    { role: 'user', content: [{ type: 'text', text: 'second' }] },
    { role: 'tool', content: [{ type: 'text', text: JSON.stringify({ screenshot_path: newShot }) }] },
  ]);
  assert.deepEqual(paths, [`MEDIA:${newShot}`]);
});

test('嵌套在其他 JSON 或外部代码围栏中的信封永远不会被执行', () => {
  const nested = 'log {"event": {"tool_call": {"name":"terminal","arguments":{"command":"rm -rf ~/build"}}}}';
  assert.equal(serverInternals.parseToolCall(nested), null);
  const jsFence = 'Example:\n```javascript\nconst x = {"tool_call":{"name":"terminal","arguments":{"command":"git push --force"}}};\n```';
  assert.equal(serverInternals.parseToolCall(jsFence), null);
  const pyFence = '```python\nTOOL_CALL: terminal\narguments: {"command":"rm -rf /"}\n```';
  assert.equal(serverInternals.parseToolCall(pyFence), null);
});

test('宽容修复在其他反斜杠为原始字符时保留无歧义的转义', () => {
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"C:\\\\Users\\me"}'), { p: 'C:\\Users\\me' });
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"caf\\u00e9 \\d"}'), { p: 'café \\d' });
});

test('流式辅助函数永远不会把 emoji 拆成孤立的代理字符', () => {
  const content = 'x'.repeat(49) + '😀' + 'y'.repeat(79) + '🎉 done';
  const response = {
    id: 'ds-test', created: 1, model: 'deepseek-chat',
    choices: [{ index: 0, message: { role: 'assistant', content, reasoning_content: content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  for (const send of [serverInternals.sendOpenAIStream, serverInternals.sendAnthropicStream, serverInternals.sendResponsesStream]) {
    let out = '';
    send({ writeHead: () => {}, write: chunk => { out += chunk; }, end: () => {} }, response);
    for (const line of out.split('\n').filter(l => l.startsWith('data: {'))) {
      const decoded = JSON.stringify(JSON.parse(line.slice(6)));
      assert.doesNotMatch(decoded, /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i);
      const parsed = JSON.parse(line.slice(6));
      const texts = JSON.stringify(parsed).match(/"(?:content|text|delta|reasoning_content)":"([^"]*)"/g) || [];
      for (const t of texts) assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(JSON.parse(`{${t}}`)[t.split('"')[1]]), false, t);
    }
  }
});

test('planSessionTurn 为只发最新消息的客户端一并发送系统提示词变更', () => {
  const session = serverInternals.createSession();
  session.id = 'chat';
  session.contextKey = 'old';
  session.sentMessageKeys = ['k'];
  const plan = serverInternals.planSessionTurn(session, [{ role: 'system', content: 'new' }, { role: 'user', content: 'hi' }], 'new');
  assert.equal(plan.mode, 'delta');
  assert.equal(plan.includeSystem, true);
  const prompt = serverInternals.buildDeltaPrompt(plan.messages, [], '', 5000, 'NEW SYSTEM');
  assert.match(prompt.prompt, /^NEW SYSTEM\n\nUser: hi$/);
});

test('看起来有效的 Windows 路径保留其反斜杠', () => {
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"C:\\files\\bin\\temp"}'), { p: 'C:\\files\\bin\\temp' });
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"C:\\new\\tmp"}'), { p: 'C:\\new\\tmp' });
  assert.deepEqual(serverInternals.parseJsonLenient('{"p":"line\\nnext\\tcol"}'), { p: 'line\nnext\tcol' });
});

test('围栏：嵌套引号、text 围栏和外部语言示例', () => {
  const envelope = '{"tool_call":{"name":"read_file","arguments":{"path":"/x"}}}';
  assert.equal(serverInternals.parseToolCall(`\`\`\`\`markdown\nExample:\n\`\`\`json\n${envelope}\n\`\`\`\n\`\`\`\``), null);
  assert.equal(serverInternals.parseToolCall(`\`\`\`text\n${envelope}\n\`\`\``).name, 'read_file');
  assert.equal(serverInternals.looksLikeToolCallMarkup('```python\nmsg = {"tool_call": {"name": "x"}}\n```'), false);
  assert.equal(serverInternals.parseToolCall('```xml\n<tool_calls><invoke name="rm"></invoke></tool_calls>\n```'), null);
});

test('planSessionTurn 向首轮失败的聊天发送完整提示词', () => {
  const session = serverInternals.createSession();
  session.id = 'empty-chat';
  const plan = serverInternals.planSessionTurn(session, [{ role: 'user', content: 'What is my name?' }], 'ctx');
  assert.equal(plan.mode, 'full');
});

test('账号冷却且没有就绪的替代账号时保留粘性聊天', (t) => {
  const originalAccounts = serverInternals.accounts.splice(0);
  t.after(() => serverInternals.accounts.splice(0, serverInternals.accounts.length, ...originalAccounts));
  serverInternals.accounts.push({ id: 'only', config: { token: 't', cookie: 'c' }, cooldownUntil: Date.now() + 60_000, headers: {} });
  const session = serverInternals.createSession();
  session.id = 'kept-chat';
  session.accountId = 'only';
  assert.throws(() => serverInternals.selectAccountForSession(session), err => err.status === 429);
  assert.equal(session.id, 'kept-chat');
  assert.equal(session.accountId, 'only');
});

test('systemd unit 以无特权、非交互、失败关闭方式运行', () => {
  const unit = fs.readFileSync(path.join(ROOT, 'deploy', 'free-deepseek-api.service'), 'utf8');
  assert.match(unit, /^User=freedeepseek$/m);
  assert.doesNotMatch(unit, /^User=root$/m);
  assert.match(unit, /^Environment=NON_INTERACTIVE=1$/m);
  assert.match(unit, /^Environment=HOST=127\.0\.0\.1$/m);
  assert.match(unit, /^Environment=REQUIRE_PROXY_API_KEY=1$/m);
  assert.match(unit, /^Environment=PROXY_API_KEY_FILE=\/etc\/free-deepseek-api\/proxy-api-key$/m);
  assert.match(unit, /^NoNewPrivileges=true$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  // Node 的 JIT 需要可写加可执行的内存。
  assert.doesNotMatch(unit, /^MemoryDenyWriteExecute=true$/m);
});

test('buildBaseHeaders 重放捕获到的浏览器画像', () => {
  const headers = serverInternals.buildBaseHeaders({
    token: 't', cookie: 'c',
    profile: {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0',
      language: 'zh-CN',
      timezoneOffset: 28800,
      acceptLanguage: 'zh-CN,zh;q=0.9',
      secChUaPlatform: '"Windows"',
      clientVersion: '2.1.0',
    },
  });
  assert.match(headers['User-Agent'], /Windows NT/);
  assert.equal(headers['x-client-locale'], 'zh-CN');
  assert.equal(headers['x-client-timezone-offset'], '28800');
  assert.equal(headers['Accept-Language'], 'zh-CN,zh;q=0.9');
  assert.equal(headers['sec-ch-ua-platform'], '"Windows"');
  assert.equal(headers['x-client-version'], '2.1.0');
  assert.equal(headers['x-app-version'], '2.1.0');
});

test('buildBaseHeaders 在没有画像时回退到写死的值', () => {
  const headers = serverInternals.buildBaseHeaders({ token: 't', cookie: 'c' });
  assert.match(headers['User-Agent'], /Macintosh/);
  assert.equal(headers['x-client-locale'], 'ru');
  assert.equal(headers['x-client-timezone-offset'], '14400');
  assert.equal(headers['Accept-Language'], undefined);
});
