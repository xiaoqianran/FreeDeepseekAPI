'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.WUXIGPT_BRIDGE_PORT = '0';
const { WuxigptBridge } = require('../lib/wuxigpt_bridge');

test('WuxiGPT 桥接：轮询、增量、续聊、跨 agent 隔离、重置、来源校验', async t => {
    const bridge = new WuxigptBridge();
    await bridge.ensureStarted();
    t.after(() => new Promise(resolve => bridge.server.close(resolve)));
    const base = 'http://127.0.0.1:' + bridge.server.address().port;
    const poll = async chat => (await fetch(base + '/poll?tab=test-tab&chat=' + chat)).json();
    const result = (task, body) => fetch(base + '/result', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: task.id, ok: true, done: true, chatId: 'chat-1', ...body }),
    });
    const deltas = [];
    let pending = bridge.askContinuation('a', { freshPrompt: '完整上下文', continuePrompt: '续聊', timeoutSec: 3, onDelta: x => deltas.push(x) });
    let task = await poll('new');
    assert.equal(task.prompt, '完整上下文');
    assert.equal(task.newChat, false);
    assert.equal((await result(task, { done: false, reply: '你' })).status, 200);
    assert.equal((await result(task, { reply: '你好' })).status, 200);
    assert.deepEqual(await pending, { reply: '你好', reasoning: '', fresh: true });
    assert.deepEqual(deltas, ['你']);
    pending = bridge.askContinuation('a', { freshPrompt: '完整', continuePrompt: '下一条', timeoutSec: 3 });
    task = await poll('chat-1');
    assert.equal(task.prompt, '下一条');
    assert.equal(task.newChat, false);
    await result(task, { reply: '完成' });
    assert.equal((await pending).fresh, false);
    pending = bridge.askContinuation('b', { freshPrompt: '独立上下文', continuePrompt: '不应发送', timeoutSec: 3 });
    task = await poll('chat-1');
    assert.equal(task.prompt, '独立上下文');
    assert.equal(task.newChat, true);
    await result(task, { chatId: 'chat-2', reply: '完成' });
    assert.equal((await pending).fresh, true);
    bridge.resetAgent('all');
    pending = bridge.askContinuation('b', { freshPrompt: '重置后完整', continuePrompt: '不应发送', timeoutSec: 3 });
    task = await poll('chat-2');
    assert.equal(task.newChat, true);
    await result(task, { reply: '完成' });
    await pending;
    assert.equal((await fetch(base + '/poll?tab=x&chat=new', { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(base + '/status').then(r => r.json())).extension_polling, true);
});

test('WuxiGPT 默认后端：模型发现、非流式与 SSE 补全', async t => {
    delete process.env.BACKEND;
    const { server } = require('../server').__test;
    const { getBridge } = require('../lib/wuxigpt_bridge');
    const bridge = getBridge();
    await bridge.ensureStarted();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        await Promise.all([server, bridge.server].map(s => new Promise(resolve => s.close(resolve))));
    });
    const api = 'http://127.0.0.1:' + server.address().port;
    const local = 'http://127.0.0.1:' + bridge.server.address().port;
    const models = await (await fetch(api + '/v1/models')).json();
    assert.equal(models.data[0].id, 'wuxigpt');
    for (const stream of [false, true]) {
        const response = fetch(api + '/v1/chat/completions', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'wuxigpt', stream, messages: [{ role: 'user', content: '你好' }] }),
        });
        let task;
        for (let i = 0; i < 100; i++) {
            const r = await fetch(local + '/poll?tab=api-test&chat=new');
            if (r.status === 200) { task = await r.json(); break; }
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(task);
        const send = body => fetch(local + '/result', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: task.id, ok: true, chatId: 'chat-api', ...body }) });
        if (stream) await send({ done: false, reply: '你' });
        await send({ done: true, reply: '你好' });
        const res = await response;
        assert.equal(res.status, 200);
        if (stream) {
            const data = await res.text();
            assert.match(data, /data: /);
            assert.match(data, /\[DONE\]/);
        } else assert.equal((await res.json()).choices[0].message.content, '你好');
    }

    const fn = { name: 'read', parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } };
    const tools = [{ type: 'function', function: fn }];
    const user = { role: 'user', content: 'inspect demo' };
    const call = { name: 'read', arguments: { path: 'D:\\demo.txt' } };
    const single = JSON.stringify({ tool_call: call });
    async function round(body, replies, endpoint = 'chat/completions', session = 'pi-a') {
        const response = fetch(api + '/v1/' + endpoint, { method: 'POST',
            headers: { 'Content-Type': 'application/json', session_id: session },
            body: JSON.stringify({ model: 'wuxigpt', ...body }), signal: AbortSignal.timeout(5000) });
        const jobs = [];
        for (const reply of replies) {
            let job;
            for (let i = 0; i < 100; i++) {
                const r = await fetch(local + '/poll?tab=api-test&chat=chat-api');
                if (r.status === 200) { job = await r.json(); break; }
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            assert.ok(job);
            jobs.push(job);
            await fetch(local + '/result', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: job.id, ok: true, chatId: 'chat-api', done: true, reply }) });
        }
        const res = await response;
        const raw = await res.text();
        const data = raw.startsWith('{') ? JSON.parse(raw) : raw.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)));
        return { data, jobs, status: res.status, raw };
    }
    const base = { tools, messages: [user] };
    const first = await round(base, [single]);
    const assistant = first.data.choices[0].message;
    const tc = assistant.tool_calls[0];
    assert.deepEqual(JSON.parse(tc.function.arguments), call.arguments);
    const next = await round({ tools, messages: [user, assistant, { role: 'tool', tool_call_id: tc.id, content: 'demo-result' }] }, ['done']);
    assert.match(next.jobs[0].prompt, /demo-result/);
    assert.ok(next.jobs[0].prompt.includes(tc.id));
    assert.doesNotMatch(next.jobs[0].prompt, /inspect demo/);
    const multi = JSON.stringify({ tool_calls: [call, { ...call, arguments: { path: 'second' } }] });
    const streamed = await round({ ...base, stream: true }, [multi]);
    assert.equal(streamed.jobs[0].stream, false);
    const calls = streamed.data.find(e => e.choices[0].delta.tool_calls).choices[0].delta.tool_calls;
    assert.deepEqual(calls.map(c => c.index), [0, 1]);
    assert.notEqual(calls[0].id, calls[1].id);
    assert.equal(streamed.data.at(-1).choices[0].finish_reason, 'tool_calls');
    const input = [{ type: 'message', ...user }];
    const rt = [{ type: 'function', ...fn }];
    const resp = await round({ tools: rt, input, stream: true }, [single], 'responses', 'pi-b');
    assert.ok(resp.jobs[0].newChat);
    assert.ok(resp.data.some(e => e.type === 'response.function_call_arguments.done'));
    const item = resp.data.at(-1).response.output[0];
    assert.equal(item.type, 'function_call');
    const back = await round({ tools: rt, input: [...input, item, { type: 'function_call_output', call_id: item.call_id, output: 'returned' }] }, ['ok'], 'responses', 'pi-b');
    assert.match(back.jobs[0].prompt, /returned/);
    assert.doesNotMatch(back.jobs[0].prompt, /inspect demo/);
    assert.equal(back.data.output_text, 'ok');
    const retry = await round({ ...base, parallel_tool_calls: false }, [multi, single]);
    assert.equal(retry.jobs.length, 2);
    assert.equal(retry.data.choices[0].finish_reason, 'tool_calls');
    const bad = await round({ ...base, tool_choice: 'required' }, [single.replace('"read"', '"other"'), '{"tool_call":{"name":"read","arguments":{}}}']);
    assert.equal(bad.status, 502);
    assert.equal(bad.data.error.type, 'malformed_tool_call');
    assert.equal((await round({ ...base, tool_choice: 'none' }, [single])).data.choices[0].message.content, single);
    const anthropic = await round({ tools: [{ name: fn.name, input_schema: fn.parameters }], messages: [user] }, [single], 'messages');
    assert.equal(anthropic.data.stop_reason, 'tool_use');

    const forced = { ...base, tool_choice: { type: 'function', function: { name: 'read' } } };
    const repaired = await round(forced, [single.slice(0, -2), single]);
    assert.ok(repaired.jobs[1].newChat);
    assert.equal(repaired.data.choices[0].message.tool_calls[0].function.name, 'read');
    const invalid = await round({ ...base, tool_choice: 'required' }, ['plain', single.replace(JSON.stringify(call.arguments), '{"path":3}')]);
    assert.equal(invalid.status, 502);
    const example = await round(base, ['Example: ' + single]);
    assert.equal(example.data.choices[0].finish_reason, 'stop');
    const dsml = await round(base, ['<tool_calls><invoke name="read"><parameter name="path">demo</parameter></invoke></tool_calls>']);
    assert.equal(dsml.data.choices[0].finish_reason, 'tool_calls');
});
