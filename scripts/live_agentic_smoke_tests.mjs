#!/usr/bin/env node
const BASE = process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 9655}`;
const API_KEY = process.env.PROXY_API_KEY || '';
const MODEL = process.env.MODEL || 'deepseek-chat';

async function post(path, body, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`timeout ${timeoutMs}ms`)), timeoutMs);
  try {
    const resp = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(API_KEY ? { authorization: `Bearer ${API_KEY}` } : {}) },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: resp.status, ok: resp.ok, text, json };
  } finally { clearTimeout(timer); }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function summarizeText(s) { return String(s || '').replace(/\s+/g, ' ').slice(0, 160); }

const tools = [{
  type: 'function',
  function: {
    name: 'get_current_time',
    description: '返回某个时区的当前本地时间。只要用户问到当前时间就使用它。',
    parameters: { type: 'object', properties: { timezone: { type: 'string' } }, required: ['timezone'] }
  }
}];

const anthropicTools = [{
  name: 'get_current_time',
  description: '返回某个时区的当前本地时间。只要用户问到当前时间就使用它。',
  input_schema: { type: 'object', properties: { timezone: { type: 'string' } }, required: ['timezone'] }
}];

const responsesTools = [{
  type: 'function',
  name: 'get_current_time',
  description: '返回某个时区的当前本地时间。只要用户问到当前时间就使用它。',
  parameters: { type: 'object', properties: { timezone: { type: 'string' } }, required: ['timezone'] }
}];

const tests = [];
function test(name, fn) { tests.push({name, fn}); }

test('1 chat/completions 纯文本', async () => {
  const r = await post('/v1/chat/completions', { model: MODEL, user: `smoke-chat-${Date.now()}`, messages: [{ role: 'user', content: '只回复：OK_CHAT' }], stream: false });
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  const content = r.json?.choices?.[0]?.message?.content || '';
  assert(/OK_CHAT/i.test(content), `内容不符合预期：${content}`);
  return summarizeText(content);
});

test('2 /v1/messages 纯文本', async () => {
  const r = await post('/v1/messages', { model: MODEL, max_tokens: 64, metadata: { user_id: `smoke-msg-${Date.now()}` }, messages: [{ role: 'user', content: '只回复：OK_MESSAGES' }], stream: false });
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  const text = (r.json?.content || []).map(b => b.text || '').join('');
  assert(/OK_MESSAGES/i.test(text), `内容不符合预期：${text}`);
  return summarizeText(text);
});

test('3 /v1/responses 纯文本', async () => {
  const r = await post('/v1/responses', { model: MODEL, user: `smoke-resp-${Date.now()}`, input: '只回复：OK_RESPONSES', stream: false });
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  assert(/OK_RESPONSES/i.test(r.json?.output_text || ''), `output_text 不符合预期：${r.json?.output_text}`);
  return summarizeText(r.json.output_text);
});

test('4 OpenAI 工具调用解析', async () => {
  const r = await post('/v1/chat/completions', { model: MODEL, user: `smoke-tool-oai-${Date.now()}`, messages: [{ role: 'user', content: 'UTC 现在几点？使用可用的工具。只输出工具请求。' }], tools, tool_choice: 'auto', stream: false }, 180000);
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  const msg = r.json?.choices?.[0]?.message || {};
  const tc = msg.tool_calls?.[0];
  assert(tc?.function?.name === 'get_current_time', `没有 tool_call 或不正确：${r.text}`);
  assert(!msg.reasoning_content, `tool_call 消息泄漏了 reasoning_content：${r.text}`);
  return `${tc.function.name} ${tc.function.arguments}`;
});

test('5 Anthropic 工具调用解析', async () => {
  const r = await post('/v1/messages', { model: MODEL, max_tokens: 128, metadata: { user_id: `smoke-tool-anth-${Date.now()}` }, messages: [{ role: 'user', content: 'UTC 现在几点？使用可用的工具。只输出工具请求。' }], tools: anthropicTools, stream: false }, 180000);
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  const block = (r.json?.content || []).find(b => b.type === 'tool_use');
  assert(block?.name === 'get_current_time', `没有 tool_use 或不正确：${r.text}`);
  assert(!r.json?.reasoning_content, `Anthropic tool_use 响应泄漏了 reasoning_content：${r.text}`);
  return `${block.name} ${JSON.stringify(block.input)}`;
});

test('6 Responses 工具调用解析', async () => {
  const r = await post('/v1/responses', { model: MODEL, user: `smoke-tool-resp-${Date.now()}`, input: 'What time is it in UTC? Use the available tool. Output only the tool request.', tools: responsesTools, stream: false }, 180000);
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  const item = (r.json?.output || []).find(o => o.type === 'function_call');
  assert(item?.name === 'get_current_time', `没有 function_call 或不正确：${r.text}`);
  assert(!(r.json?.output || []).some(o => o.type === 'reasoning'), `Responses function_call 输出泄漏了 reasoning 项：${r.text}`);
  return `${item.name} ${item.arguments}`;
});

test('7 Anthropic 流式工具调用只含工具块', async () => {
  const r = await post('/v1/messages', { model: MODEL, max_tokens: 256, metadata: { user_id: `smoke-tool-stream-${Date.now()}` }, messages: [{ role: 'user', content: '创建一个名为 test-deepseek.py 的小脚本文件，打印当前日期和时间。使用可用的工具。只输出工具请求。' }], tools: [{ name: 'write_file', description: '写入本地文件。用户要求创建文件时使用。', input_schema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } }], stream: true }, 180000);
  assert(r.ok, `HTTP ${r.status}: ${r.text}`);
  assert(/"type":"tool_use"/.test(r.text), `流中没有 tool_use 块：${summarizeText(r.text)}`);
  assert(!/"type":"text_delta"/.test(r.text), `工具流在 tool_use 之前/期间包含 text delta：${summarizeText(r.text)}`);
  assert(!/reasoning_content|\[reasoning\]|reasoning_summary/.test(r.text), `工具流泄漏了推理内容：${summarizeText(r.text)}`);
  return 'tool_use 块，无推理/文本 delta';
});

test('8 OpenAI 多轮工具循环延续同一聊天（#23、#30）', async () => {
  const user = `smoke-tool-loop-${Date.now()}`;
  const messages = [{ role: 'user', content: 'UTC 现在几点？使用可用的工具，然后告诉我你得到的时间。' }];
  const first = await post('/v1/chat/completions', { model: MODEL, user, messages, tools, stream: false }, 180000);
  assert(first.ok, `HTTP ${first.status}: ${first.text}`);
  const tc = first.json?.choices?.[0]?.message?.tool_calls?.[0];
  assert(tc?.function?.name === 'get_current_time', `no/incorrect tool_call: ${first.text}`);
  messages.push({ role: 'assistant', content: null, tool_calls: [tc] });
  messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ timezone: 'UTC', time: '13:37:00' }) });
  const second = await post('/v1/chat/completions', { model: MODEL, user, messages, tools, stream: false }, 180000);
  assert(second.ok, `HTTP ${second.status}: ${second.text}`);
  const content = second.json?.choices?.[0]?.message?.content || '';
  assert(/13:37/.test(content), `最终回答没有使用工具结果：${second.text}`);
  return summarizeText(content);
});

let failed = 0;
for (const t of tests) {
  const start = Date.now();
  try {
    const details = await t.fn();
    console.log(`PASS ${t.name} (${Date.now()-start}ms): ${details}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${t.name}: ${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
