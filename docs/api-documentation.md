# FreeDeepseekAPI — API 参考

## 概述

默认后端为 WuxiGPT Chrome 插件桥接：直接运行 `npm start`，API 地址为 `http://127.0.0.1:9655/v1`，模型为 `wuxigpt`，支持文本多轮及流式补全，支持客户端函数工具调用，暂不支持图片输入。以下 DeepSeek 专属 API 说明需显式设置 `BACKEND=deepseek` 后使用。

FreeDeepseekAPI 把 **DeepSeek Web 聊天**（`chat.deepseek.com`）暴露为本地的
OpenAI 与 Anthropic 兼容端点。Agent 和 SDK（Hermes、Cline、
Claude Code、OpenCode、Open WebUI、OpenAI SDK、自定义脚本）可以借此使用
网页模型，支持工具调用、流式输出、推理输出和按 agent 隔离的会话。

- **默认地址：** `http://127.0.0.1:9655`（`HOST`、`PORT`）
- **模型：** 统一 DeepSeek Web 模式下的 DeepSeek-V4.1-Flash（见[模型](#5-模型)）
- **依赖：** 无（Node.js 18+；`npm run auth` 需要 Node.js 22+）

---

## 1. 架构

```
┌──────────────┐  POST /v1/chat/completions   ┌────────────────────┐
│ Agent / SDK  │  POST /v1/messages           │  FreeDeepseekAPI   │
│ (client)     │  POST /v1/responses          │  (Node.js, :9655)  │
│              │ ───────────────────────────► │                    │
│              │ ◄─────────────────────────── │  sessions, tools,  │
└──────────────┘  JSON or SSE                 │  retries, accounts │
                                              └─────────┬──────────┘
                                                        │
                      ┌─────────────────────────────────┼──────────────────────┐
                      ▼                                 ▼                      ▼
         /api/v0/chat/create_pow_challenge   /api/v0/chat_session/create   /api/v0/chat/completion
                                     (chat.deepseek.com, SSE answer)
```

---

## 2. 代理使用的 DeepSeek Web 端点

这些内部端点**并非官方接口**，可能随时变更且不另行通知。

### 2.1 创建 PoW 挑战

```
POST https://chat.deepseek.com/api/v0/chat/create_pow_challenge
Authorization: Bearer <token>
Cookie: <deepseek.com cookies>
x-hif-dliq / x-hif-leim: <optional browser headers>

{"target_path": "/api/v0/chat/completion"}

→ {"data": {"biz_data": {"challenge": {"algorithm", "challenge", "salt", "signature", "difficulty", "expire_at"}}}}
```

登录过期时返回 HTTP 200 且 `"biz_data": null`；`npm run doctor`
会把这种情况报告为失败。

### 2.2 创建聊天会话

```
POST https://chat.deepseek.com/api/v0/chat_session/create
{}
→ {"data": {"biz_data": {"id": "<uuid>"}}}   (newer builds: biz_data.chat_session.id)
```

### 2.3 聊天补全（SSE）

```
POST https://chat.deepseek.com/api/v0/chat/completion
X-DS-PoW-Response: <base64 JSON {algorithm, challenge, salt, answer, signature, target_path}>

{
  "chat_session_id": "<uuid>",
  "parent_message_id": <int|null>,     // null for the first message of a chat
  "model_type": "default",             // DEEPSEEK_MODEL_TYPE; empty = omitted
  "prompt": "<text>",
  "ref_file_ids": [],
  "thinking_enabled": false,           // DeepThink toggle
  "search_enabled": false,             // Search toggle
  "action": null,
  "preempt": false
}
```

回答以片段（fragment）形式流式返回：

```
data: {"request_message_id":1,"response_message_id":2}
data: {"v":{"response":{"message_id":2,"fragments":[],"status":"WIP"}}}
data: {"p":"response/fragments","o":"APPEND","v":[{"type":"THINK","content":"..."}]}
data: {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":"Hel"}]}
data: {"p":"response/fragments/-1/content","o":"APPEND","v":"lo"}
data: {"v":" world"}
data: {"p":"response/status","o":"SET","v":"FINISHED"}
```

- `RESPONSE`/`SEARCH` 片段是正文，`THINK` 片段是推理过程。
- `status: INCOMPLETE` 表示撞到了输出上限；代理会请求续写。
- `{"type":"error","content":"..."}` 事件携带模型错误，例如
  “Содержание слишком длинное”（内容过长）或限流。
- 每次补全都需要用 DeepSeek 的 SHA3 WASM 模块算出一个新的 PoW 答案
  （`lib/pow.js`，每个 WASM URL 只编译一次）。

---

## 3. 代理端点

设置了 `PROXY_API_KEY`（或 `PROXY_API_KEY_FILE`）时，除
`GET /`、`/health` 和 `/readyz` 外，每个端点都要求
`Authorization: Bearer <key>` 或 `x-api-key: <key>`。该密钥只保护本地代理；
发往 DeepSeek 的是保存在本地的网页登录态。浏览器请求只接受来自
loopback 来源、以及 `PROXY_CORS_ORIGINS` 中精确列出的来源。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/`, `/health` | 存活检查。带有效密钥（或未配置密钥）时还返回模型、账号、会话 |
| `GET` | `/readyz` | 至少一个账号当前可服务时返回 `200`，否则 `503` |
| `GET` | `/v1/models` | 支持的模型别名 |
| `GET` | `/v1/model-capabilities` | 全部别名及其网页标志、能力、弃用状态 |
| `POST` | `/v1/chat/completions` | OpenAI Chat Completions（`stream` true/false） |
| `POST` | `/v1/messages` | Anthropic Messages 兼容层 |
| `POST` | `/v1/responses` | OpenAI Responses 兼容层 |
| `GET` | `/v1/sessions` | 活跃的 agent 会话 |
| `POST` | `/reset-session?agent=<id>` | 丢弃某个 agent 的远程聊天（保留本地历史） |
| `POST` | `/reset-session?agent=all` | 丢弃全部会话 |

### 3.1 Chat Completions

```
POST /v1/chat/completions
{
  "model": "deepseek-chat",
  "messages": [
    {"role": "system", "content": "..."},        // "developer" is treated as system
    {"role": "user", "content": "..."},
    {"role": "assistant", "content": null, "tool_calls": [...]},
    {"role": "tool", "tool_call_id": "call_...", "content": "..."}
  ],
  "tools": [{"type": "function", "function": {"name": "...", "description": "...", "parameters": {...}}}],
  "stream": false,
  "user": "agent-id"                            // optional session key
}
```

非流式响应：

```json
{
  "id": "ds-<ts>",
  "object": "chat.completion",
  "model": "deepseek-chat",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": "..." ,
      "reasoning_content": "...",
      "tool_calls": [{"id": "call_...", "type": "function", "function": {"name": "...", "arguments": "{...}"}}]
    },
    "finish_reason": "stop | length | tool_calls"
  }],
  "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0,
            "completion_tokens_details": {"reasoning_tokens": 0}}
}
```

工具调用轮次中 `content` 为 `null`，且不返回 `reasoning_content`。
Token 数是估算值（字符数 / 4）；DeepSeek Web 不报告用量。

流式（`stream: true`）：**不带工具**的请求在 DeepSeek 生成的同时实时流式
返回（先推理，后正文）。**带工具**的请求会先缓冲，直到确认回答是工具调用
还是文本；期间代理在沉默超过 `DEEPSEEK_STREAM_KEEPALIVE_MS` 后写入
`: keep-alive` SSE 注释。响应头随第一个事件发出，因此在此之前的失败保留
其 HTTP 状态码；之后的失败以流内错误形式到达
（此处为 `data: {"error": {...}}`，Anthropic 和 Responses 为 `event: error`），
OpenAI 和 Anthropic SDK 会将其抛为异常。

```
data: {"object":"chat.completion.chunk","choices":[{"delta":{"role":"assistant","content":""}}]}
data: {"object":"chat.completion.chunk","choices":[{"delta":{"reasoning_content":"..."}}]}
data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"..."}}]}
data: {"object":"chat.completion.chunk","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_...","type":"function","function":{...}}]}}]}
data: {"object":"chat.completion.chunk","choices":[{"delta":{},"finish_reason":"stop"}]}
data: [DONE]
```

### 3.2 Anthropic Messages

```
POST /v1/messages
{
  "model": "deepseek-chat",
  "max_tokens": 1024,
  "system": "optional",
  "messages": [{"role": "user", "content": "Hello"}],
  "tools": [{"name": "get_time", "description": "...", "input_schema": {...}}],
  "stream": false,
  "metadata": {"user_id": "agent-session-id"}
}
```

响应使用 Anthropic 内容块（`text` 或 `tool_use`），`stop_reason` 为
`end_turn`、`tool_use` 或 `max_tokens`。流式依次发出
`message_start`、`content_block_*`、`message_delta`、`message_stop`；工具轮次
只包含 `tool_use` 块。请求中早先的 `thinking` 块和图片不会以文本形式转发。

Claude Code：

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:9655"
export ANTHROPIC_AUTH_TOKEN="dummy-key"   # or your PROXY_API_KEY
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude --model deepseek-chat
```

### 3.3 OpenAI Responses

```
POST /v1/responses
{
  "model": "deepseek-chat",
  "input": "Hello" | [ {"type":"message",...}, {"type":"function_call",...}, {"type":"function_call_output",...} ],
  "instructions": "optional system prompt",
  "tools": [{"type": "function", "name": "get_time", "parameters": {...}}],
  "stream": false
}
```

返回 `object: "response"`，含 `output` 项（`reasoning`、`message`、
`function_call`）和 `output_text`；流式发出 `response.*` 事件。

### 3.4 会话

```
GET /v1/sessions
→ {"agents": [{"agent": "dev-agent", "session_id": "<uuid>", "message_count": 4, "account": "account_1",
               "history_size": 2, "tracked_messages": 7, "remote_chars": 51234, "busy": false, "age_min": 3}],
   "total": 1}

POST /reset-session?agent=dev-agent
→ {"status": "session_reset", "agent": "dev-agent", "history_preserved": 2, "history": "..."}
```

文本恰好为 `/new` 的聊天消息会重置该 agent 的会话和历史，不调用 DeepSeek。

---

## 4. 会话与上下文

### 4.1 会话键

| 来源 | 会话键 |
| --- | --- |
| `x-agent-session` 请求头 | 其值 |
| 请求体 `session` / `user`（Anthropic：`metadata.user_id`） | 其值 |
| 无键的 loopback 客户端 | `dev-agent` |
| 无键的其他客户端 | 客户端 IP |

每个键同一时间拥有一条 DeepSeek 聊天，并粘性绑定一个 auth 账号。

### 4.2 只发送新增内容

Agent 每次请求都发送全部历史。代理为每个会话记住已存在于 DeepSeek
聊天中的消息指纹，以及该聊天起始时的系统提示词/工具：

- **续接** —— 请求重复了已知消息并新增了消息：只有新消息（工具结果、
  下一轮用户输入）发往现有聊天，后面附一小段 `[Tool reminder]`，
  列出工具和 JSON 调用格式。
- **分叉** —— 历史被客户端编辑或压缩，或系统提示词/工具变了，或请求没有
  新增内容：新聊天接收完整提示词。
- **单消息客户端** —— 只发送最新一条用户消息的客户端会持续与同一聊天
  对话；每当必须新建聊天时，会注入本地恢复历史。

聊天在达到 100 条消息、满 2 小时、或累计超过 `DEEPSEEK_MAX_SESSION_CHARS`
字符后，会被新聊天取代（带压缩后的完整提示词）。发往新聊天的完整提示词
受 `DEEPSEEK_MAX_PROMPT_CHARS` 约束（默认 80 000）：保留系统提示词开头、
工具手册、任务开头和最近的轮次；中间替换为
`[Earlier context compacted by FreeDeepseekAPI]`，响应携带
`X-FreeDeepseek-Context-Compacted: true`（流式响应仅当压缩发生在第一个
事件发出之前时）。

### 4.3 并发

DeepSeek 每条聊天同一时间只生成一个回答。某 agent 的请求在途时，
另一个使用相同会话键的请求会在一条独立的、一次性的 DeepSeek 聊天中
得到服务，而不是追加到忙碌的那条。

### 4.4 恢复

| 情况 | 动作 |
| --- | --- |
| 补全 HTTP 400/404/500 | 用完整提示词新建聊天，一次 |
| “Too many messages” / HTTP 429 / 401 / 403 | 账号冷却；在另一个就绪账号上重放，否则向客户端返回 429/401/403 |
| 空回答 | 新建聊天，最多重试 `DEEPSEEK_MAX_RETRIES` 次（默认 2） |
| 内容过长 | 新建聊天，每次重试缩小提示词预算 |
| `INCOMPLETE` / `length` | 最多 2 次自动续写 |
| 工具标记损坏 | 带严格指令重试一次，否则 502 `malformed_tool_call` |
| `DEEPSEEK_STREAM_IDLE_TIMEOUT_MS` 内无数据 | 504 `request_timeout` |

---

## 5. 模型

DeepSeek 于 2026-09-10 把网页模式 “Instant”、“Expert” 和 “Vision” 合并为
一个统一模式（DeepSeek-V4.1-Flash），并于 2026-09-14 退役 V4 Pro。因此所有
别名发送相同的 `model_type`，区别仅在 DeepThink 和 Search 开关：

| 别名 | DeepThink | Search | 说明 |
| --- | --- | --- | --- |
| `deepseek-chat`, `deepseek-default`, `deepseek-v4-flash`, `deepseek-v4.1-flash` | – | – | |
| `deepseek-v3` | – | – | 已弃用别名 |
| `deepseek-reasoner`, `deepseek-r1` | ✓ | – | `r1` 为已弃用别名 |
| `deepseek-chat-search`, `deepseek-default-search` | – | ✓ | |
| `deepseek-reasoner-search`, `deepseek-r1-search` | ✓ | ✓ | |
| `deepseek-expert`, `deepseek-v4-pro` | ✓ | – | 已弃用：Expert/V4 Pro 不复存在 |
| `deepseek-expert-search` | ✓ | ✓ | 已弃用 |
| `deepseek-vision` | – | – | 默认启用；设 `DEEPSEEK_IMAGE_UPLOAD=0` 可禁用 |

未知模型名返回 `400 invalid_model`。

### 图片（已实机验证；设 `DEEPSEEK_IMAGE_UPLOAD=0` 可禁用）

2026-10-07 的实机验证确认了内联 PNG/JPEG 上传、文件状态从 `PENDING`
经 `PARSING` 轮询到 `SUCCESS`，以及补全中的 `ref_file_ids`。合成图片的
文字、颜色、形状和排布均被正确描述，另检查了无文字图片对照组。模型把
近正方形的矩形称为正方形，因此精确的形状分类仍可能需要人工复核。内联
图片上传默认启用。设 `DEEPSEEK_IMAGE_UPLOAD=0` 可禁用上传，提示词中保留
原有的图片标记。

内联图片（OpenAI `image_url` / Responses `input_image` data URL、
Anthropic base64 `image` 块，包括 `tool_result` 内部的）用该聊天的账号上传：

1. 为 `target_path: /api/v0/file/upload_file` 获取 PoW 挑战；
2. `POST /api/v0/file/upload_file`（multipart 字段 `file`，请求头
   `X-DS-PoW-Response`）→ `data.biz_data.id`；
3. `GET /api/v0/file/fetch_files?file_ids=<id>`，直到文件状态为
   `SUCCESS`（失败状态以 `502 image_upload_failed` 结束请求）；
4. 补全在 `ref_file_ids` 中携带这些 id。

复用的聊天只接收新消息中的图片；新聊天接收最近的
`DEEPSEEK_MAX_IMAGES` 张。只上传 PNG、JPEG、WebP 和 GIF；已上传文件 id
按账号复用 30 分钟；上传计入 `DEEPSEEK_REQUEST_DEADLINE_MS`。远程
`https://` 图片 URL 永不抓取。提示词中每张图片显示为 `[Image <hash> attached]`。

---

## 6. 工具调用

DeepSeek Web 没有原生工具调用，因此代理把工具手册加入系统提示词并解析
回答。要求的格式是：

```
{"tool_call":{"name":"read_file","arguments":{"path":"/tmp/a"}}}
```

同样接受：`TOOL_CALL: name` + `arguments: {...}`、带
`tool_call`/`tool_calls`/`function_call` 信封的 ```` ```json ```` 代码块、
`<tool_call>{...}</tool_call>`，以及 DeepSeek DSML
（`<｜DSML｜tool_calls>…`，包括网页版的双竖线变体）。裸
`{"name":...,"arguments":...}` 示例永不执行，只接受请求中列出的工具，
且每轮只返回一个工具调用。

解析器会修复未转义的反斜杠（Windows 路径）和 JSON 字符串内的原始换行。
标注为其他语言的代码围栏会被忽略。早先的工具调用以相同的 JSON 信封
回放给 DeepSeek，工具结果以 `[Tool Result: <name>]` 形式回放。

---

## 7. 配置

所有设置都是环境变量；项目目录中的 `.env` 会自动加载
（完整列表见 `.env.example`）。

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `9655` | 监听地址 |
| `PROXY_API_KEY` / `PROXY_API_KEY_FILE` | – | 客户端的 Bearer 密钥 |
| `REQUIRE_PROXY_API_KEY` | `0` | 无密钥时拒绝启动 |
| `PROXY_CORS_ORIGINS` | – | 额外允许的浏览器来源 |
| `DEEPSEEK_AUTH_PATH` / `DEEPSEEK_AUTH_DIR` | `./deepseek-auth.json` | Auth 文件；逗号列表或目录构成账号池 |
| `DEEPSEEK_ACCOUNT_COOLDOWN_MS` | `600000` | 401/403/429 后的冷却 |
| `DEEPSEEK_RATE_LIMIT_COOLDOWN_MS` | `60000` | “Too many messages” 后的冷却 |
| `DEEPSEEK_MAX_PROMPT_CHARS` | `80000` | 新聊天的最大提示词 |
| `DEEPSEEK_MAX_SESSION_CHARS` | `3 × max prompt` | 聊天累计大小上限 |
| `DEEPSEEK_MAX_RETRIES` | `2` | 空/溢出重试（0–10） |
| `DEEPSEEK_MODEL_TYPE` | `default` | 发往上游的 `model_type` |
| `DEEPSEEK_CLIENT_VERSION` | `2.0.0` | 模拟的网页客户端版本请求头 |
| `DEEPSEEK_FETCH_TIMEOUT_MS` | `60000` | 连接/响应头超时 |
| `DEEPSEEK_STREAM_IDLE_TIMEOUT_MS` | `60000` | 回答流内的最大沉默 |
| `DEEPSEEK_STREAM_MAX_MS` | `600000` | 单个回答流的最大时长 |
| `DEEPSEEK_STREAM_KEEPALIVE_MS` | `10000` | 流式响应发出 `: keep-alive` 注释前的沉默 |
| `DEEPSEEK_REQUEST_DEADLINE_MS` | `120000` | 重试/续写循环的预算 |
| `DEEPSEEK_MAX_CONCURRENT` | `24` | 在途补全上限，超过返回 503 |
| `DEEPSEEK_IMAGE_UPLOAD` | `1`（未设即启用；`0` 禁用） | 把内联图片上传到 DeepSeek |
| `DEEPSEEK_MAX_IMAGES` / `DEEPSEEK_MAX_IMAGE_BYTES` | `4` / 7 MB | 新聊天图片上限 / 单图上限 |
| `DEEPSEEK_FILE_TIMEOUT_MS` / `DEEPSEEK_FILE_POLL_MS` | `60000` / `1000` | 等待 DeepSeek 处理图片 |
| `NON_INTERACTIVE` / `SKIP_ACCOUNT_MENU` | `0` | 不显示菜单直接启动 |

Auth 文件格式（`npm run auth` / `npm run auth:import`，保持 `0600`）：

```json
{
  "token": "<DeepSeek userToken>",
  "cookie": "<all deepseek.com cookies>",
  "hif_dliq": "<optional>",
  "hif_leim": "<optional>",
  "wasmUrl": "https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.<hash>.wasm"
}
```

---

## 8. 错误

```json
{"error": {"message": "...", "type": "...", "agent": "...", "failed_session_id": "...", "retry_attempts": 2}}
```

| 状态 | 类型 | 含义 |
| --- | --- | --- |
| 400 | `invalid_request_error` | 请求体不是 JSON 或 `messages` 为空 |
| 400 | `invalid_model` / `unsupported_model` | 未知或不支持的别名 |
| 400 | `context_length_exceeded` | 重试后 DeepSeek 仍以过长为由拒绝提示词 |
| 401 | `authentication_error` | 代理密钥缺失/错误，或 DeepSeek 拒绝登录 |
| 403 | `cors_error` | 浏览器来源不允许 |
| 404 | – | 未知端点 |
| 413 | `payload_too_large` | 请求体超过 10 MB |
| 429 | `rate_limit_error` / `rate_limit` | DeepSeek 限流或全部账号冷却中（带 `Retry-After`） |
| 502 | `empty_response` / `malformed_tool_call` | DeepSeek 没有返回可用内容 |
| DeepSeek 的状态码 | `upstream_http_error` | 其他 DeepSeek HTTP 错误以其状态码透传（如 400、404、500） |
| 503 | `overloaded` / `no_auth` | 在途请求过多，或未配置 auth |
| 504 | `request_timeout` | DeepSeek 卡住或请求截止时间已过 |

---

## 9. 限制

- 依赖 DeepSeek Web 的私有契约；DeepSeek 可随时更改。
- 工具调用是提示词模拟的：每轮一个调用，模型仍可能无视格式。
- 图片上传已实机验证，但依赖私有 Web API 契约，DeepSeek 可能更改；其他文件不上传。
- 用量数字是估算值。
- 同一账号上的全部 agent 共享其速率限制；并行 agent 请使用账号池。
