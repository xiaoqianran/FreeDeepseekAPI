'use strict';

// 网页回复必须是完整、独立的调用。普通讲解中的示例不能触发执行。
// 原文协议只接受单个完整调用。CDATA 内的空白、引号和反斜杠均为参数内容。
const rawFields = new Map([
    ['bash', ['command']],
    ['write', ['path', 'content']],
    ['edit', ['path', 'oldText', 'newText']],
]);

function rawInstruction(schemas) {
    const examples = [];
    for (const [name, fields] of rawFields) {
        if (!schemas.has(name)) continue;
        examples.push('<raw_tool name="' + name + '">' +
            fields.map(key => '<' + key + '><![CDATA[...]]></' + key + '>').join('') + '</raw_tool>');
    }
    if (!examples.length) return '';
    return ['Alternative to JSON for scripts or complex text: reply with a single fenced code block labeled raw_tool and nothing else.',
        'Use one template below. Replace ... with exact literal text, no escaping or extra whitespace inside CDATA.',
        'For literal ]]> or additional arguments use strict JSON. Split long tasks into small complete calls.',
        ...examples].join('\n');
}

function parseRawTool(raw, schemas) {
    const start = raw.match(/^<raw_tool\s+name="(bash|write|edit)">\s*/);
    if (!start || !schemas.has(start[1])) return null;
    const name = start[1];
    const args = {};
    let rest = raw.slice(start[0].length);
    for (const key of rawFields.get(name)) {
        const prefix = '<' + key + '><![CDATA[';
        const suffix = ']]></' + key + '>';
        const end = rest.indexOf(']]>');
        if (!rest.startsWith(prefix) || end < prefix.length || !rest.startsWith(suffix, end)) return null;
        args[key] = rest.slice(prefix.length, end);
        rest = rest.slice(end + suffix.length).trimStart();
    }
    if (rest !== '</raw_tool>') return null;
    if (name === 'edit' && schemas.get(name).properties?.edits) {
        const { path, oldText, newText } = args;
        return { name, arguments: { path, edits: [{ oldText, newText }] } };
    }
    return { name, arguments: args };
}

function policy(params, tools) {
    const choice = params.tool_choice ?? 'auto';
    if (params.parallel_tool_calls !== undefined && typeof params.parallel_tool_calls !== 'boolean')
        throw Error('parallel_tool_calls 必须是布尔值');
    const mode = typeof choice === 'string' ? choice : choice.type;
    const name = choice.function?.name ?? choice.name;
    const disabled = mode === 'none';
    const forced = mode === 'function' || mode === 'tool';
    const parallel = params.parallel_tool_calls !== false && !choice.disable_parallel_tool_use;
    const available = disabled ? [] : tools.filter(t => t?.type === 'function' && t.function?.name &&
        (!forced || t.function.name === name));
    const required = forced || mode === 'required' || mode === 'any';
    if ((!required && !disabled && mode !== 'auto') || (required && !available.length) ||
        (!disabled && !forced && available.length !== tools.length)) throw Error('工具定义或 tool_choice 无效');
    const schemas = new Map(available.map(t => [t.function.name, t.function.parameters || {}]));
    if (schemas.size !== available.length) throw Error('工具名称重复');
    const instruction = available.length ? [
        required ? 'A tool call is mandatory.' : 'Answer normally when no tool is needed.',
        forced ? 'Use only ' + name + '.' : '',
        parallel ? 'For independent calls you may also use {"tool_calls":[{"name":"...","arguments":{}}]}.' : 'Return at most one call.',
        rawInstruction(schemas),
    ].filter(Boolean).join('\n') : '';
    return { available, schemas, required, parallel, instruction };
}

// 轻量检查常见参数约束，完整的工具 schema 仍由客户端验证。
function valid(value, schema = {}, depth = 0) {
    if (depth > 40 || schema === false) return false;
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (schema.type && ![schema.type].flat().some(t => t === type || (t === 'integer' && Number.isInteger(value)))) return false;
    if (schema.enum && !schema.enum.includes(value)) return false;
    if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
    if (schema.anyOf && !schema.anyOf.some(s => valid(value, s, depth + 1))) return false;
    if (type === 'array' && schema.items) return value.every(v => valid(v, schema.items, depth + 1));
    if (type !== 'object') return true;
    if (schema.required?.some(k => !Object.hasOwn(value, k))) return false;
    return Object.entries(value).every(([k,v]) => Object.hasOwn(schema.properties || {}, k)
        ? valid(v, schema.properties[k], depth + 1) : schema.additionalProperties !== false);
}

function parseReply(text, rules, helpers) {
    // 网页模型常输出中文弯引号 “ ”（U+201C/201D），JSON 与正则都不认。
    // 先按原样解析以保护字符串数据；失败且确实含弯引号时才归一化重试。
    try {
        return parseReplyNormalized(text, rules, helpers);
    } catch (e) {
        const norm = String(text || '').replace(/[“”＂]/g, '"').replace(/[‘’＇]/g, "'");
        if (norm === String(text || '')) throw e;
        return parseReplyNormalized(norm, rules, helpers);
    }
}

function parseReplyNormalized(text, rules, helpers) {
    const { parseJsonLenient: repair, coerceToolCallObject, parseToolCall, looksLikeToolCallMarkup } = helpers;
    function parseJsonLenient(value) {
        try { return JSON.parse(value); }
        catch { return repair(value); }
    }
    if (!rules.schemas.size) return [];
    if (text.length > 256 * 1024 && looksLikeToolCallMarkup(text)) throw Error('工具响应过长');
    let raw = text.trim();
    const fence = raw.match(/^```(?:json|tool_calls?|raw_tool)?\s*\n([\s\S]*?)\n?```$/i);
    const rawFence = /^```raw_tool\b/i.test(raw);
    if (fence) raw = fence[1].trim();
    const invalid = () => { throw Error('工具格式、名称、数量或参数不符合本轮声明'); };
    let calls = [];
    if (rawFence && (!fence || !raw.startsWith('<raw_tool'))) invalid();
    if (/^<raw_tool\b/i.test(raw)) {
        if (raw.length > 256 * 1024) invalid();
        const item = parseRawTool(raw, rules.schemas);
        if (!item) invalid();
        calls = [coerceToolCallObject({ tool_call: item })];
    } else if (/^```tool_calls?\b/i.test(raw) ||
        /^```(?:json)?\s*\{\s*["“”](?:tool_calls?|function_call)\b/i.test(raw)) {
        invalid();
    } else if (/^\{\s*["“”](?:tool_calls?|function_call)\b/.test(raw) ||
        (raw.startsWith('{') && /"(tool_calls?|function_call)"\s*:/.test(raw))) {
        if (raw.length > 256 * 1024) invalid();
        const obj = parseJsonLenient(raw);
        if (Object.keys(obj).length !== 1) invalid();
        if (Object.hasOwn(obj, 'tool_calls')) {
            if (!Array.isArray(obj.tool_calls) || !obj.tool_calls.length || obj.tool_calls.length > 32) invalid();
            calls = obj.tool_calls.map(item => coerceToolCallObject({ tool_call: item }));
        } else calls = [coerceToolCallObject(obj)];
    } else if (/^<tool_call>[\s\S]*<\/tool_call>$/i.test(raw) && (raw.match(/<tool_call>/gi) || []).length === 1) {
        calls = [coerceToolCallObject(parseJsonLenient(raw.slice(11,-12)), { allowBare: true })];
    } else if (/^<(?:(?:[｜|]+DSML[｜|]+)?tool_calls)>[\s\S]*<\/([｜|]+DSML[｜|]+)?tool_calls>$/i.test(raw)) {
        calls = [parseToolCall(raw)];
    } else if (/^TOOL_CALL:\s*[\w-]+\s*(?:arguments:\s*)?\{/i.test(raw)) {
        const [, name, args] = raw.match(/^TOOL_CALL:\s*([\w-]+)\s*(?:arguments:\s*)?(\{[\s\S]*\})$/i) || [];
        if (!name) invalid();
        calls = [coerceToolCallObject({ tool_call: { name, arguments: parseJsonLenient(args) } })];
    } else if (rules.required || (looksLikeToolCallMarkup(raw) && /^[<{｜|]/.test(raw))) invalid();
    if (!rules.parallel && calls.length > 1) invalid();
    for (const call of calls) {
        if (!call || !rules.schemas.has(call.name) || !valid(JSON.parse(call.arguments), rules.schemas.get(call.name))) invalid();
    }
    return calls;
}

module.exports = { policy, parseReply, valid };
