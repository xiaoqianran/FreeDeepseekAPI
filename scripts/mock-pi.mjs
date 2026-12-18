import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const piRoot = process.argv[2] || process.env.PI_CODING_AGENT_ROOT;
if (!piRoot) throw new Error('Pass the isolated official Pi install directory');
const codingAgentPackage = JSON.parse(readFileSync(join(piRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'), 'utf8'));
if (codingAgentPackage.name !== '@earendil-works/pi-coding-agent') throw new Error('Expected the official @earendil-works/pi-coding-agent package');
const cli = join(piRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
console.log('Official Pi Coding Agent:', codingAgentPackage.version);
process.env.BACKEND = 'wuxigpt';
process.env.PORT = '0';
process.env.WUXIGPT_BRIDGE_PORT = '0';
const { server } = require('../server').__test;
const { getBridge } = require('../lib/wuxigpt_bridge');
const bridge = getBridge();
const origin = 'https://wuxigpt.wuxiapptec.com';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));


async function verifyToolReplyExtraction() {
  const source = await readFile(new URL('../chrome-extension/content.js', import.meta.url), 'utf8');
  const helper = source.match(/function toolReply\(box, reply\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(helper, 'content.js must expose the isolated tool reply extractor');
  const context = { textOf: element => element.innerText };
  vm.runInNewContext(helper + '; globalThis.extract = toolReply;', context);
  const payload = JSON.stringify({ tool_call: { name: 'read', arguments: { path: 'alpha.txt' } } });
  const box = { querySelectorAll: () => [{ innerText: payload }] };
  assert.equal(context.extract(box, 'json\n复制代码\n' + payload), payload);
  const example = 'Example:\njson\n复制代码\n' + payload;
  assert.equal(context.extract(box, example), example);
  console.log('PASS content.js: strips standalone code toolbar, preserves explanatory examples');
}

async function startServer(server) {
  if (!server.listening) await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function mockWebTurn(tab, page, index, child, output) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Pi exited before web turn ${index+1} (code ${child.exitCode}):\n${output.stderr}\n${output.stdout.slice(-5000)}`);
    const url = `http://127.0.0.1:${bridge.server.address().port}/poll?tab=${tab}&chat=${page.chatId}`;
    const response = await fetch(url, { headers: { Origin: origin } });
    if (response.status === 204) { await sleep(20); continue; }
    if (!response.ok) throw new Error(`bridge poll ${response.status}`);
    const task = await response.json();
    assert.equal(task.action, 'ask');
    assert.equal(task.tools, true, 'Pi must declare tools to the browser model');
    page.prompts.push(task.prompt);
    console.log(`  web turn ${index + 1}: ${task.newChat ? 'new chat' : 'continue'}, prompt ${task.prompt.length} chars`);
    if (index === 1) assert.match(task.prompt, /ALPHA_CONTENT_123/, 'second model turn must receive first read result');
    if (index === 2) assert.match(task.prompt, /BETA_CONTENT_456/, 'third model turn must receive second read result');
    const reply = index === 0
      ? JSON.stringify({ tool_call: { name: 'read', arguments: { path: 'alpha.txt' } } })
      : index === 1
        ? JSON.stringify({ tool_call: { name: 'read', arguments: { path: 'beta.txt' } } })
        : 'Both files were read successfully: ALPHA_CONTENT_123 and BETA_CONTENT_456.';
    const result = await fetch(`http://127.0.0.1:${bridge.server.address().port}/result`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: task.id, ok: true, done: true, reply, chatId: page.chatId }),
    });
    assert.equal(result.status, 200);
    page.replies.push(reply);
    return;
  }
  throw new Error(`Timed out waiting for Pi web turn ${index+1}; bridge=${JSON.stringify(bridge.status())}\n${output.stderr}\n${output.stdout.slice(-5000)}`);
}

async function runPi(api, root) {
  const workdir = await mkdtemp(join(tmpdir(), 'pi-official-work-'));
  const agentDir = join(root, api);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(workdir, 'alpha.txt'), 'ALPHA_CONTENT_123\n');
  await writeFile(join(workdir, 'beta.txt'), 'BETA_CONTENT_456\n');
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const config = {
    $schema: 'https://pi.dev/schemas/models.schema.json',
    providers: { wuxigpt: {
      baseUrl, api, apiKey: 'no_key',
      compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: 'openai' },
      models: [{ id: 'wuxigpt', name: 'WuxiGPT Mock', input: ['text'], reasoning: false,
        contextWindow: 32768, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } },
  };
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(config, null, 2));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultTools: ['read'] }));
  const page = { chatId: 'mock-page-' + api, prompts: [], replies: [] };
  const args = [cli, '--agent-dir', agentDir, '--model', 'wuxigpt/wuxigpt', '--thinking', 'off',
    '--tools', 'read', '--no-session', '--no-extensions', '--no-skills', '--no-mcp', '--mode', 'json', '--print',
    'Read alpha.txt and beta.txt. Use the read tool for each file, then report both exact contents.'];
  const child = spawn(process.execPath, args, { cwd: workdir, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output.stdout += chunk; process.stdout.write(chunk); });
  child.stderr.on('data', chunk => { output.stderr += chunk; process.stderr.write(chunk); });
  const monitor = (async () => {
    await mockWebTurn('pi-mock-' + api, page, 0, child, output);
    await mockWebTurn('pi-mock-' + api, page, 1, child, output);
    await mockWebTurn('pi-mock-' + api, page, 2, child, output);
  })();
  const result = await Promise.race([
    new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    }),
    monitor.then(() => new Promise(resolve => {
      const check = setInterval(() => { if (child.exitCode !== null) { clearInterval(check); resolve({ code: child.exitCode }); } }, 50);
      setTimeout(() => { clearInterval(check); resolve({ code: child.exitCode, timeout: true }); }, 60000).unref();
    })),
  ]);
  if (result.timeout) child.kill();
  if (result.code !== 0) throw new Error(`Pi ${api} exited ${result.code}: ${output.stderr}\n${output.stdout.slice(-5000)}`);
  assert.equal(page.prompts.length, 3, 'expected two tool calls and one final answer');
  assert.match(output.stdout, /ALPHA_CONTENT_123/);
  assert.match(output.stdout, /BETA_CONTENT_456/);
  console.log(`PASS ${api}: official Pi Coding Agent executed read twice and returned final answer`);
  console.log(output.stdout.split(/\r?\n/).filter(line => /tool_execution_(start|end)|message_end|agent_end/.test(line)).slice(-12).join('\n'));
  await rm(workdir, { recursive: true, force: true });
}

try {
  await verifyToolReplyExtraction();
  await startServer(server);
  await bridge.ensureStarted();
  server.on('request', req => console.log('[api]', req.method, req.url));
  for (const api of ['openai-responses', 'openai-completions']) {
    bridge.resetAgent('all');
    await runPi(api, join(tmpdir(), 'pi-official-agentdir'));
  }
} finally {
  for (const instance of [server, bridge.server]) {
    if (instance.listening) await new Promise(resolve => { instance.close(resolve); instance.closeAllConnections?.(); });
  }
}
