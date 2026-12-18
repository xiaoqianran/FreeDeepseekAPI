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

test('WuxiGPT API：模型发现、非流式与 SSE 补全', async t => {
    process.env.BACKEND = 'wuxigpt';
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
});
