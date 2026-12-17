'use strict';
// 最小化的 .env 支持（KEY=value 行，可选 `export` 前缀，可选引号，
// # 注释），使文档中的“把 .env.example 复制为 .env”流程无需任何依赖
// 即可工作。环境中已存在的变量始终优先于文件中的值。
// 由 server.js 和辅助脚本共用。

const fs = require('fs');

function loadDotEnv(file, env = process.env) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { return 0; }
    let loaded = 0;
    for (const line of raw.split(/\r?\n/)) {
        const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (!match || env[match[1]] !== undefined) continue;
        let value = match[2];
        const quoted = value.match(/^(["'])([\s\S]*)\1$/);
        if (quoted) value = quoted[2];
        else value = value.replace(/\s+#.*$/, '');
        env[match[1]] = value;
        loaded++;
    }
    return loaded;
}

module.exports = { loadDotEnv };
