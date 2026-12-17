'use strict';
// DeepSeek Web API 的工作量证明（PoW）求解器。
//
// PoW WASM 模块在同一 URL 下不会变化，因此只编译一次并缓存编译好的
// WebAssembly.Module；每次求解只新建一个实例（干净的线性内存）。
// 这样每次补全（以及每次重试）都不再重复下载和编译，并给 WASM 拉取
// 加上硬超时，卡住的 CDN 永远不会让请求无限挂起。
//
// 由 server.js 和 client.js 共用（此前两处各有一份逐字相同的副本）。

const moduleCache = new Map(); // wasmUrl -> Promise<WebAssembly.Module>

async function loadModule(wasmUrl, { timeoutMs = 15000 } = {}) {
    if (!wasmUrl) throw new Error('POW：缺少 wasmUrl');
    if (!moduleCache.has(wasmUrl)) {
        const p = (async () => {
            const resp = await fetch(wasmUrl, { signal: AbortSignal.timeout(timeoutMs) });
            if (!resp.ok) throw new Error(`POW：无法拉取 WASM（HTTP ${resp.status}）`);
            const bytes = await resp.arrayBuffer();
            return WebAssembly.compile(bytes);
        })();
        moduleCache.set(wasmUrl, p);
        // 不要缓存失败的下载——让下一次求解重新拉取。
        p.catch(() => moduleCache.delete(wasmUrl));
    }
    return moduleCache.get(wasmUrl);
}

async function solvePOW(challenge, wasmUrl, opts = {}) {
    const module = await loadModule(wasmUrl, opts);
    // 从已编译的 Module 实例化会直接返回 Instance
    // （不像字节形式那样返回 { instance, module } 包装对象）。
    const instance = await WebAssembly.instantiate(module, { wbg: {} });
    const e = instance.exports;
    const encoder = new TextEncoder();
    const prefix = challenge.salt + '_' + challenge.expire_at + '_';
    const cBytes = encoder.encode(challenge.challenge);
    const pBytes = encoder.encode(prefix);
    const cP = e.__wbindgen_export_0(cBytes.length, 1) >>> 0;
    const pP = e.__wbindgen_export_0(pBytes.length, 1) >>> 0;
    new Uint8Array(e.memory.buffer, cP, cBytes.length).set(cBytes);
    new Uint8Array(e.memory.buffer, pP, pBytes.length).set(pBytes);
    const sp = e.__wbindgen_add_to_stack_pointer(-16);
    e.wasm_solve(sp, cP, cBytes.length, pP, pBytes.length, challenge.difficulty);
    const dv = new DataView(e.memory.buffer);
    const code = dv.getInt32(sp, true);
    const ans = dv.getFloat64(sp + 8, true);
    e.__wbindgen_add_to_stack_pointer(16);
    // code 为 0 表示无解；nonce 为 0 是合法答案。
    if (code === 0 || !Number.isFinite(ans) || ans < 0) throw new Error('POW 求解失败');
    return Math.floor(ans);
}

module.exports = { solvePOW, _moduleCache: moduleCache };
