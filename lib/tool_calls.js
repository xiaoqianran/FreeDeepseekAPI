'use strict';

// 网页回复必须是完整、独立的调用。普通讲解中的示例不能触发执行。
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
    ].join(' ') : '';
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
    const { parseJsonLenient, coerceToolCallObject, parseToolCall, looksLikeToolCallMarkup } = helpers;
    if (!rules.schemas.size) return [];
    if (text.length > 256 * 1024 && looksLikeToolCallMarkup(text)) throw Error('工具响应过长');
    let raw = text.trim();
    const fence = raw.match(/^```(?:json|tool_calls?)?\s*\n([\s\S]*?)\n?```$/i);
    if (fence) raw = fence[1].trim();
    const invalid = () => { throw Error('工具格式、名称、数量或参数不符合本轮声明'); };
    let calls = [];
    if (raw.startsWith('{') && /"(tool_calls?|function_call)"\s*:/.test(raw)) {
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

module.exports = { policy, parseReply };
