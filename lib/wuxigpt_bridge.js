'use strict';

const http = require('node:http');
const { randomUUID } = require('node:crypto');

const HOST = '127.0.0.1';
const PORT = Number(process.env.WUXIGPT_BRIDGE_PORT || 8766);
const CHAT_URL = 'https://wuxigpt.wuxiapptec.com/chat';
const ORIGIN = new URL(CHAT_URL).origin;
const TTL_MS = 30 * 60 * 1000;

// 单任务串行：同一个网页不能同时接收两条消息。
class WuxigptBridge {
    constructor() {
        this.queue = [];
        this.waiters = new Set();
        this.active = null;
        this.tabs = new Map();
        this.lastPoll = 0;
        this.server = http.createServer((req, res) => {
            this.handle(req, res).catch(() => {
                if (!res.headersSent) res.writeHead(400);
                if (!res.writableEnded) res.end();
            });
        });
    }

    ensureStarted() {
        if (this.server.listening) return Promise.resolve();
        if (!this.starting) {
            this.starting = new Promise((resolve, reject) => {
                const onError = err => { this.server.off('listening', onListen); reject(err); };
                const onListen = () => { this.server.off('error', onError); resolve(); };
                this.server.once('error', onError);
                this.server.once('listening', onListen);
                this.server.listen(PORT, HOST);
            }).finally(() => { this.starting = null; });
        }
        return this.starting;
    }

    status() {
        const ago = this.lastPoll ? Math.floor((Date.now() - this.lastPoll) / 1000) : null;
        return { extension_polling: ago !== null && ago < 5, last_poll_ago_sec: ago,
            queued: this.queue.length, busy: !!this.active };
    }

    resetAgent(agentId) {
        for (const [tab, state] of this.tabs) {
            if (agentId === 'all' || state.agentId === agentId) this.tabs.delete(tab);
        }
        for (const job of [...this.queue, this.active].filter(Boolean)) {
            if (agentId === 'all' || job.agentId === agentId) {
                // 已发送的 DOM 任务不能撤回；等它完成后再发下一条。
                if (job === this.active) job.invalidated = true;
                else this.finish(job, new Error('会话已重置'));
            }
        }
    }

    askContinuation(agentId, { freshPrompt, continuePrompt, timeoutSec = 180, onDelta, plan, turn, signal, tools = false }) {
        return new Promise((resolve, reject) => {
            const job = { id: randomUUID(), agentId, freshPrompt, continuePrompt,
                timeoutSec, onDelta, resolve, reject, plan, turn, signal, tools };
            job.cancel = () => {
                if (this.active === job) job.invalidated = true;
                else this.finish(job, new Error('客户端已断开'));
            };
            if (signal?.aborted) return reject(new Error('客户端已断开'));
            signal?.addEventListener('abort', job.cancel, { once: true });
            job.timer = setTimeout(() => {
                if (job.tab) this.tabs.delete(job.tab);
                this.finish(job, new Error('等待 WuxiGPT 插件或回复超时'));
            }, Math.max(1, timeoutSec) * 1000);
            this.queue.push(job);
            this.notify();
        });
    }

    finish(job, error, result) {
        clearTimeout(job.timer);
        job.signal?.removeEventListener('abort', job.cancel);
        if (this.active === job) this.active = null;
        else this.queue = this.queue.filter(item => item !== job);
        this.notify();
        if (error) job.reject(error);
        else job.resolve(result);
    }

    // 每个排队任务只通知一个后台，不传递提示词，也不改变领取状态。
    notify() {
        const job = this.queue[0];
        if (this.active || !job || job.notified || !this.waiters.size) return;
        job.notified = true;
        this.waiters.values().next().value(true);
    }

    async handle(req, res) {
        const reply = (code, body) => {
            res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(body === undefined ? undefined : JSON.stringify(body));
        };
        // 防止外部网页通过 DNS rebinding 访问本机桥接。
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(req.headers.host || '')) return reply(403);
        const url = new URL(req.url, 'http://127.0.0.1');
        const origin = req.headers.origin;
        const isExtension = /^chrome-extension:\/\/[a-p]{32}$/.test(origin || '');
        if (origin && origin !== ORIGIN && !(isExtension && ['/status', '/wake'].includes(url.pathname))) return reply(403);
        if (origin) {
            res.setHeader('Access-Control-Allow-Origin', origin);
            res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-WuxiGPT-Wake');
        }
        if (req.method === 'OPTIONS') return reply(204);
        if (req.method === 'GET' && url.pathname === '/status') return reply(200, this.status());
        if (req.method === 'GET' && url.pathname === '/wake') {
            if ((origin && !isExtension) || req.headers['x-wuxigpt-wake'] !== '1') return reply(403);
            if (this.waiters.size >= 8) return reply(503);
            const cleanup = () => {
                clearTimeout(timer);
                this.waiters.delete(send);
            };
            const send = wake => {
                cleanup();
                if (wake) reply(200, { wake: true });
                else reply(204);
            };
            const timer = setTimeout(() => send(false), 20000);
            res.once('close', cleanup);
            this.waiters.add(send);
            this.notify();
            return;
        }
        if (req.method === 'GET' && url.pathname === '/poll') {
            const tab = url.searchParams.get('tab'), chat = url.searchParams.get('chat');
            if (!tab || !chat) return reply(400);
            this.lastPoll = Date.now();
            for (const [key, state] of this.tabs) {
                if (Date.now() - state.updatedAt > TTL_MS) this.tabs.delete(key);
            }
            if (this.active || !this.queue.length) return reply(204);
            const job = this.queue.shift();
            const state = this.tabs.get(tab);
            let fresh = !state || state.agentId !== job.agentId || state.chat !== chat || chat === 'new';
            if (!fresh && job.plan) {
                const delta = job.plan(state.turn);
                if (delta) job.continuePrompt = delta;
                else fresh = true;
            }
            job.tab = tab;
            job.fresh = fresh;
            this.tabs.delete(tab);
            this.active = job;
            return reply(200, { id: job.id, action: 'ask', prompt: fresh ? job.freshPrompt : job.continuePrompt,
                newChat: fresh && chat !== 'new', tools: job.tools, stream: !!job.onDelta, timeoutSec: job.timeoutSec });
        }
        if (req.method === 'POST' && url.pathname === '/result') {
            let raw = '';
            req.setEncoding('utf8');
            for await (const chunk of req) {
                raw += chunk.toString();
                if (raw.length > 2 * 1024 * 1024) return reply(413);
            }
            const body = JSON.parse(raw);
            const job = this.active;
            if (!job || body.id !== job.id) return reply(404);
            if (body.done === false && body.ok === true) {
                if (!job.invalidated && job.onDelta) job.onDelta(String(body.reply || ''), String(body.reasoning || ''));
            } else if (body.ok === true && body.done === true && !job.invalidated) {
                if (body.chatId && body.chatId !== 'new') this.tabs.set(job.tab, {
                    turn: job.turn, agentId: job.agentId, chat: body.chatId, updatedAt: Date.now(),
                });
                this.finish(job, null, { reply: String(body.reply || ''), reasoning: String(body.reasoning || ''), fresh: job.fresh });
            } else {
                const err = new Error(job.invalidated ? '会话已重置' : String(body.error || 'WuxiGPT 桥接失败'));
                if (body.partial) err.partial = String(body.partial);
                this.finish(job, err);
            }
            return reply(200, { ok: true });
        }
        return reply(404);
    }
}

let bridge;
function getBridge() {
    if (!bridge) bridge = new WuxigptBridge();
    return bridge;
}
module.exports = { getBridge, HOST, PORT, CHAT_URL, WuxigptBridge };
