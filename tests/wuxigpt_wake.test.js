const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
process.env.WUXIGPT_BRIDGE_PORT = '0';
const { WuxigptBridge } = require('../lib/wuxigpt_bridge');

test('后台复用页面，关页后按需恢复，通知不领取任务', async t => {
    const bridge = new WuxigptBridge();
    await bridge.ensureStarted();
    const base = 'http://127.0.0.1:' + bridge.server.address().port;
    const ac = new AbortController();
    t.after(() => {
        ac.abort();
        bridge.server.close();
        bridge.server.closeAllConnections();
    });
    let install, startup, created = 0, injected = 0;
    const tabs = [];
    const chrome = {
        runtime: {
            onInstalled: { addListener(fn) { install = fn; } },
            onStartup: { addListener(fn) { startup = fn; } },
        },
        storage: { local: { get: async () => ({ bridgeBase: base }) } },
        alarms: { create() {}, onAlarm: { addListener() {} } },
        scripting: { executeScript() { injected++; } },
        tabs: {
            query: async () => tabs.slice(),
            create(tab) { created++; tabs.push({ ...tab, id: created, status: 'complete' }); },
        },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../chrome-extension/background.js'), 'utf8'), {
        chrome, navigator: { userAgent: 'Chrome' }, URL, AbortSignal,
        fetch: (url, opts) => fetch(url, { ...opts, signal: ac.signal }),
    });
    install({ reason: 'install' });
    startup();
    await new Promise(setImmediate);
    assert.equal(created, 1);
    assert.equal(tabs[0].active, false);
    tabs[0].url += '/session';
    install({ reason: 'update' });
    await new Promise(setImmediate);
    assert.equal(created, 1);
    assert.equal(injected, 1);
    tabs.length = 0;
    assert.equal((await fetch(base + '/wake')).status, 403);
    assert.equal(created, 1);
    const job = bridge.askContinuation('test', { freshPrompt: 'test', timeoutSec: 5, signal: ac.signal });
    const cancelled = assert.rejects(job, /客户端已断开/);
    for (let i = 0; i < 100 && !tabs.length; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(created, 2);
    assert.equal(bridge.status().queued, 1);
    assert.equal(bridge.status().busy, false);
    ac.abort();
    await cancelled;
});
