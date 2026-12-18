# FreeDeepseekAPI

<p align="center">
  <strong>默认使用 WuxiGPT Chrome 插件桥接的本地 OpenAI 兼容 API 代理</strong>
</p>

<p align="center">
  <a href="https://github.com/ForgetMeAI/FreeDeepseekAPI/blob/main/LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-green.svg" /></a>
  <img alt="Node.js 18 plus" src="https://img.shields.io/badge/node-18%2B-339933.svg" />
  <img alt="No npm dependencies" src="https://img.shields.io/badge/dependencies-0-blue.svg" />
  <img alt="OpenAI compatible" src="https://img.shields.io/badge/OpenAI-compatible-111111.svg" />
</p>

<p align="center">
  <a href="#-快速开始">快速开始</a> •
  <a href="#-功能特性">功能特性</a> •
  <a href="#-请求示例">请求示例</a> •
  <a href="#-模型">模型</a> •
  <a href="#-endpoints">Endpoints</a> •
  <a href="#-open-webui">Open WebUI</a>
</p>

FreeDeepseekAPI 默认通过 **WuxiGPT Chrome 插件**提供本地 OpenAI 兼容 API；也可显式设置 `BACKEND=deepseek` 直连 DeepSeek Web Chat。下方 DeepSeek 专属授权、模型、图片和无头部署说明仅适用于该可选模式。

DeepSeek 直连模式通过独立 Chrome Profile 获取登录凭证；默认 WuxiGPT 模式不读取这些凭证，仅通过已登录网页的插件桥接。

> ⚠️ 这是一个实验性的 web-chat 代理。DeepSeek 可能随时更改其内部 Web API 且不另行通知。生产场景请优先使用 DeepSeek 官方付费 API，更可靠。

ForgetMeAI: https://t.me/forgetmeai

---

## 导航

- [这能带来什么](#-这能带来什么)
- [功能特性](#-功能特性)
- [快速开始](#-快速开始)
- [Windows 启动](#-windows-启动)
- [Linux / Chromium 启动](#-linux--chromium-启动)
- [VPS / headless 启动](#-vps--headless-启动)
- [在 VPS 上常驻服务（systemd）](#-在-vps-上常驻服务systemd)
- [Rootless Podman](#-rootless-podman)
- [Diagnostics / doctor](#-diagnostics--doctor)
- [Session reuse 与重置聊天](#-session-reuse-与重置聊天)
- [Multi-account pool](#-multi-account-pool)
- [控制台授权的设想](#-控制台授权的设想)
- [验证运行](#-验证运行)
- [请求示例](#-请求示例)
  - [Chat Completions](#chat-completions)
  - [Reasoning](#reasoning)
  - [Web search](#web-search)
  - [Streaming](#streaming)
  - [Anthropic Messages API](#anthropic-messages-api)
  - [OpenAI Responses API](#openai-responses-api)
  - [Tool calling](#tool-calling)
- [模型](#-模型)
- [Endpoints](#-endpoints)
- [Open WebUI](#-open-webui)
- [刷新登录](#-刷新登录)
- [项目状态](#-项目状态)

---

## ✨ 这能带来什么

- 把 DeepSeek Web 当作本地 API endpoint 使用。
- 把 DeepSeek 接入 Open WebUI 和其他 OpenAI 兼容客户端。
- 获取普通 JSON 响应或 streaming SSE。
- 使用 reasoning 模型，并单独拿到 `reasoning_content`。
- 通过 Anthropic Messages API shim 配合 Claude Code / Anthropic SDK 工作。
- 通过 OpenAI Responses API shim 配合新一代 OpenAI/Codex 风格客户端。
- 为不同的 agent/user 保持相互独立的 web 会话。

## 🚀 功能特性

- **OpenAI 兼容 API：** `POST /v1/chat/completions`
- **Anthropic 兼容 shim：** `POST /v1/messages`
- **OpenAI Responses shim：** `POST /v1/responses`
- **Streaming：** SSE 分块响应，以及普通的 non-stream JSON 响应
- **Reasoning 输出：** thinking 模型单独返回 `reasoning_content`
- **Tool calling：** 解析 OpenAI tools、Anthropic tools 和 Responses function tools
- **Model capabilities：** `GET /v1/model-capabilities`，给出 alias → 真实 web 模式的映射
- **Agent sessions：** 每个 `user` / agent id 一条独立的 DeepSeek 会话
- **Session recovery：** 自动重置过期的 chain/session
- **零依赖：** proxy 只需 Node.js 18+（`npm run auth` 需要 Node.js 22+），无任何 npm 依赖

---

## ⚡ 快速开始

默认 WuxiGPT：在 Chrome 扩展管理页加载本项目的 `chrome-extension` 目录，正常登录 WuxiGPT 并保持对话页打开，然后在项目目录运行：

```bash
npm start
```

无需 DeepSeek 授权或启动菜单。API 地址为 `http://127.0.0.1:9655/v1`，模型为 `wuxigpt`，桥接端口为 8766。支持文本多轮和流式回复，支持客户端函数工具调用，暂不支持图片输入。

### WuxiGPT 接入 Pi Coding Agent

更新后重启 Node 服务，在 Chrome 扩展管理页重新加载插件并刷新对话页。将以下提供商合并到 Pi 的 ~/.pi/agent/models.json 中，保留其他已有提供商。

~~~json
{
  "providers": {
    "wuxigpt": {
      "baseUrl": "http://127.0.0.1:9655/v1",
      "api": "openai-responses",
      "apiKey": "no_key",
      "compat": {
        "sendSessionAffinityHeaders": true,
        "sessionAffinityFormat": "openai"
      },
      "models": [
        { "id": "wuxigpt", "name": "WuxiGPT", "input": ["text"], "reasoning": false }
      ]
    }
  }
}
~~~

no_key 仅适用于未启用鉴权的本机代理。启用鉴权时请使用代理密钥对应的环境变量。Pi 中通过 /model 选择 wuxigpt。也可以将 api 设置为 openai-completions。

- 支持 /v1/responses、/v1/chat/completions 和 /v1/messages。网页生成调用请求，代理校验并转换，Pi 执行工具后回传结果。代理不会执行网页给出的命令。
- 支持 auto、none、required 与指定函数。多个调用请使用单个 tool_calls 数组，最多 32 项。parallel_tool_calls 为 false 时只接受一项。实际执行顺序由客户端控制。网页生成不保证遵守约束，格式或参数无效时最多重新生成一次。
- 无工具时保留实时流式输出。启用工具时先等待完整正文，期间发送 SSE 保活，再返回文本或结构化调用。代理仅检查常用参数约束，客户端仍须验证完整 schema 和操作权限。
- 请为不同对话提供独立的 x-agent-session 或 session_id，并携带完整对话历史及调用 ID。切换网页或重建会话时依靠客户端历史恢复，不支持仅通过 previous_response_id 找回历史。
- 提示词、工具定义和工具结果会发送给 WuxiGPT 网页。请先用无敏感信息的测试目录验证读取文件和回传结果，不要在要求数据完全离线的场景中使用。

### 官方 Pi Coding Agent 多轮 Mock

使用官方完整 CLI（不是单独的 Agent Core）验证工具执行和多轮结果回传。Mock 只模拟 WuxiGPT 网页输出，Pi 使用真实内置 read 工具读取临时文件；不会请求真实 WuxiGPT，也不会修改项目依赖。

PowerShell：

    $piRoot = Join-Path $env:TEMP "pi-official-mock"
    npm install --prefix $piRoot --ignore-scripts @earendil-works/pi-coding-agent@1.10.0
    node scripts/mock-pi.mjs $piRoot

分别验证 openai-responses 和 openai-completions：每种协议连续调用 read 两次，检查第一份文件结果是否进入第二轮提示词、第二份结果是否进入第三轮，并核对最终答案。

成功时会输出 PASS openai-responses 和 PASS openai-completions。这属于官方 Pi CLI + 本地 Mock 网页的端到端验证，不替代真实网页联调。

**参考项目**　WuxiGPT 的 Pi 接入、增量消息处理、工具调用解析与异常恢复设计参考了 [panprofit/ds-api-proxy](https://github.com/panprofit/ds-api-proxy)。本项目沿用自己的 Chrome 插件桥接和协议转换实现。

### 可选：DeepSeek 直连

如需使用下面的 DeepSeek 专属说明，请先在 `.env` 中设置 `BACKEND=deepseek`（Windows PowerShell 也可使用 `$env:BACKEND = 'deepseek'`）。

```bash
git clone https://github.com/ForgetMeAI/FreeDeepseekAPI.git
cd FreeDeepseekAPI
npm run auth
npm start
```

`npm run auth` 会打开授权菜单：

1. 选择第 `1` 项；
2. 在独立的 Chrome Profile 里登录 DeepSeek；
3. 发送一条简短消息，比如 `ok`；
4. 回到终端，按 Enter。

> `npm run auth` 使用 Node.js 内置的 WebSocket，因此需要
> Node.js 22+。proxy 本身可在 Node.js 18+ 上运行；如果 Node 版本较旧，
> 请通过 `npm run auth:import` 导入现成的 `deepseek-auth.json`。

`npm start` 会显示启动菜单：

- `1` — 授权 / 刷新 DeepSeek 登录
- `2` — 导入 auth 文件 / cookies
- `3` — 显示模型和状态
- `4` — 启动 proxy（默认项，按 Enter）
- `5` — 退出

配置可以写进 `.env`（模板见 `.env.example`）：`npm start`、
`npm run auth` 和 `npm run doctor` 都会自行读取。环境变量的优先级
高于 `.env` 中的值。

无菜单的 headless/CI 启动方式：

```bash
NON_INTERACTIVE=1 npm start
# 或
SKIP_ACCOUNT_MENU=1 npm start
```

服务器默认监听：

```text
http://localhost:9655
```

默认情况下 proxy 只能从本机访问。如需从网络访问，请显式指定监听地址
和一个独立的 proxy 密钥：

```bash
HOST=0.0.0.0 PROXY_API_KEY='replace-with-a-long-random-value' npm start
```

之后以 `Authorization: Bearer <key>` 或 `x-api-key: <key>` 的形式
传递密钥（Anthropic SDK 就是这样发送的）。如果没有设置
`PROXY_API_KEY`，non-health endpoints 将不做任何鉴权，因此不要把
这样的实例暴露到网络上。

浏览器请求只允许来自 loopback origin。如果 UI 部署在其他地址上，
请通过逗号分隔把它的确切 origin 加进来，例如
`PROXY_CORS_ORIGINS=https://ui.example.com,http://192.168.1.20:3000`。

---

## 🪟 Windows 启动

默认 WuxiGPT 按快速开始操作。以下为 DeepSeek 直连模式：

```powershell
git clone https://github.com/ForgetMeAI/FreeDeepseekAPI.git
cd FreeDeepseekAPI
$env:BACKEND = 'deepseek'
npm run auth
npm start
```

如果 Chrome 安装在非标准位置，请显式指定路径：

```powershell
$env:CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"
npm run auth
```

如果找不到 Chrome，`npm run auth` 现在会打印针对 Windows/macOS/Linux 的现成处理说明，而不是一串看不懂的 stack trace。

---

## 🐧 Linux / Chromium 启动

以下为 DeepSeek 直连模式：

```bash
git clone https://github.com/ForgetMeAI/FreeDeepseekAPI.git
cd FreeDeepseekAPI
CHROME_PATH=$(which chromium) npm run auth
BACKEND=deepseek npm start
```

如果 Chromium 的命令名不同：

```bash
CHROME_PATH=$(which chromium-browser) npm run auth
# 或
CHROME_PATH=$(which google-chrome) npm run auth
```

---

## 🖥 VPS / headless 启动

服务器上没有 Chrome 时，最可靠的流程是：

1. 在有 GUI/Chrome 的家用电脑上：

```bash
npm run auth
```

2. 把 `deepseek-auth.json` 复制到 VPS：

```bash
scp deepseek-auth.json user@your-vps:/opt/FreeDeepseekAPI/deepseek-auth.json
```

3. 在 VPS 上导入/校验该文件，并设置安全的权限：

```bash
cd /opt/FreeDeepseekAPI
npm run auth:import -- --input ./deepseek-auth.json
npm run doctor -- --offline
```

4. 以非交互方式启动 proxy：

```bash
BACKEND=deepseek NON_INTERACTIVE=1 npm start
```

除了现成的 `deepseek-auth.json`，也可以导入浏览器导出的 cookie 文件：

```bash
DEEPSEEK_TOKEN="<token>" npm run auth:import -- --input ./cookies.json
```

> 重要：`deepseek-auth.json` 等同于你的 DeepSeek Web 登录凭证。不要提交到 Git、不要公开，文件权限请保持 `0600`。

---

## 🛠 在 VPS 上常驻服务（systemd）

不用容器的方案：proxy 作为系统服务运行在独立用户下，崩溃自动重启，
并随服务器开机启动。需要 Node.js 18+（`node` 位于 `/usr/bin` 或
`/usr/local/bin`）。

```bash
# 1. 用户和代码
sudo useradd --system --home /opt/FreeDeepseekAPI --shell /usr/sbin/nologin freedeepseek
sudo git clone https://github.com/ForgetMeAI/FreeDeepseekAPI /opt/FreeDeepseekAPI

# 2. 密钥：在家用电脑上用 `npm run auth` 得到的 auth 文件，以及给客户端用的密钥
sudo install -d -m 0750 -o root -g freedeepseek /etc/free-deepseek-api
sudo install -m 0600 -o freedeepseek -g freedeepseek ./deepseek-auth.json /etc/free-deepseek-api/deepseek-auth.json
openssl rand -hex 32 | sudo install -m 0600 -o freedeepseek -g freedeepseek /dev/stdin /etc/free-deepseek-api/proxy-api-key

# 3. 服务
sudo cp /opt/FreeDeepseekAPI/deploy/free-deepseek-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now free-deepseek-api

# 4. 验证
curl -fsS http://127.0.0.1:9655/readyz
sudo -u freedeepseek env DEEPSEEK_AUTH_PATH=/etc/free-deepseek-api/deepseek-auth.json node /opt/FreeDeepseekAPI/scripts/doctor.js
journalctl -u free-deepseek-api -f
```

- 服务只监听 `127.0.0.1:9655`，并要求密钥
  （`Authorization: Bearer <密钥>` 或 `x-api-key`）。密钥保存在
  `/etc/free-deepseek-api/proxy-api-key`。
- 外部访问请走带 HTTPS 的 reverse proxy（nginx/Caddy）或 SSH 隧道。
  如果确实需要直接监听网络，在 `/etc/free-deepseek-api/env` 里设置
  `HOST=0.0.0.0`（其他 `DEEPSEEK_*` 配置也放那里）。
- 更新：`cd /opt/FreeDeepseekAPI && sudo git pull && sudo systemctl restart free-deepseek-api`。
- 刷新 DeepSeek 登录：用同样的命令放入新文件，以保留属主和权限，
  然后重启服务：
  `sudo install -m 0600 -o freedeepseek -g freedeepseek ./deepseek-auth.json /etc/free-deepseek-api/deepseek-auth.json && sudo systemctl restart free-deepseek-api`。

---

## 🦭 Rootless Podman

容器只用于非交互地运行 proxy。浏览器授权请在宿主机上用
`npm run auth` 完成：auth 脚本和 `deepseek-auth.json` 不会被复制进镜像。

请用普通用户运行 Podman，不要加 `sudo`。

1. 构建本地镜像：

```bash
podman build --format docker --tag localhost/free-deepseek-api:local --file Containerfile .
```

2. 通过 Podman secrets 传入 DeepSeek auth 和独立的 proxy 密钥：

```bash
podman secret create --replace free-deepseek-auth ./deepseek-auth.json

printf 'Proxy API key: '
IFS= read -r -s PROXY_API_KEY
printf '\n'
printf '%s' "$PROXY_API_KEY" |
  podman secret create --replace free-deepseek-proxy-key -
```

请使用足够长的随机密钥。该值会保留在当前 shell 的 `PROXY_API_KEY`
变量中以便验证 API；它不会进入镜像，也不会出现在 Podman 命令行里。

3. 以最小权限启动容器：

```bash
podman run --detach \
  --name free-deepseek-api \
  --publish 127.0.0.1:9655:9655 \
  --secret free-deepseek-auth,target=deepseek-auth.json,uid=1000,gid=1000,mode=0400 \
  --secret free-deepseek-proxy-key,target=proxy-api-key,uid=1000,gid=1000,mode=0400 \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  localhost/free-deepseek-api:local
```

容器内已预设 `NON_INTERACTIVE=1`、`HOST=0.0.0.0` 以及两个 secret
的路径。`REQUIRE_PROXY_API_KEY=1` 会在密钥 secret 缺失或为空时阻止
容器启动。宿主机上端口只发布到 `127.0.0.1`；在没有单独的网络
firewall/access policy 时，不要去掉这个地址。

4. 验证 liveness、账号 readiness 和受保护的 endpoint：

```bash
podman healthcheck run free-deepseek-api
curl --fail http://127.0.0.1:9655/readyz
curl --fail \
  -H "Authorization: Bearer $PROXY_API_KEY" \
  http://127.0.0.1:9655/v1/models
```

内置 healthcheck 检查本地 `/health`（进程是否存活）。
构建时的 `--format docker` 是必需的：在 OCI 格式（Podman 默认）下，
`HEALTHCHECK` 指令会被静默丢弃。
如果当前没有任何 DeepSeek auth 账号能处理请求，`/readyz` 还会额外
返回 `503`。容器诊断命令：

```bash
podman logs free-deepseek-api
podman inspect --format '{{.State.Health.Status}}' free-deepseek-api
```

停止并删除容器，同时删除保存的 Podman secrets：

```bash
podman stop free-deepseek-api
podman rm free-deepseek-api
podman secret rm free-deepseek-auth free-deepseek-proxy-key
unset PROXY_API_KEY
```

轮换 auth 或 proxy key 时，请替换对应的 secret 并重建容器，以免
行为随 Podman 版本而异。

---

## 🩺 Diagnostics / doctor

```bash
npm run doctor
# 不向 DeepSeek 发起网络请求：
npm run doctor -- --offline
```

`doctor` 会检查：

- 是否找到 `deepseek-auth.json` / `DEEPSEEK_AUTH_DIR`；
- JSON 是否有效；
- 是否包含 `token`、`cookie`、`wasmUrl`；
- macOS/Linux 上文件权限是否安全（`0600`）；
- 正常运行时，DeepSeek PoW endpoint 是否可达。

如果看到 `data.biz_data is null`、`fetch failed`、`401/403/429`，
或者 Hermes/OpenCode 看不到模型，第一步先运行 `npm run doctor`。

---

## ♻️ Session reuse 与重置聊天

FreeDeepseekAPI 不会无缘无故为每个 HTTP 请求新建一个 DeepSeek 聊天。逻辑如下：

- 一个 `x-agent-session`、`session` 或 `user` → 一条 DeepSeek chat session；
- 如果 session id 已存在，proxy 会复用它，并通过 `parent_message_id` 继续这条 chain；
- agent（Hermes、Cline、Claude Code、OpenCode……）在每个请求里都会带上全部历史。proxy 会记住哪些消息已经存在于 DeepSeek 聊天中，只向活跃聊天发送**新消息**（tool 结果、新问题），外加一句简短的 tool call 格式提醒。以前每一步都会把整个对话（最长 80,000 字符）重新发送，聊天上下文呈平方级膨胀，十几步之后 DeepSeek 就开始回空答案、提示「内容太长」，或者不再调用 tools（#23、#30）；
- 如果客户端改动了历史（压缩/编辑过）、换了 system prompt 或 tools 集合，就会以完整 prompt 开一个新的 DeepSeek 聊天；
- 出现以下情况会自动 reset：TTL 到期、DeepSeek session 出错、消息 chain 过长，或聊天中累计字符超过 `DEEPSEEK_MAX_SESSION_CHARS`（默认 3 × `DEEPSEEK_MAX_PROMPT_CHARS`）；
- 同一 agent 的并行请求（例如 Hermes 的后台 review）不会混进同一个聊天：第二个请求会在一个独立的临时 DeepSeek 聊天中处理；
- 本地 history 会以简短上下文的形式保留，以便新的 DeepSeek session 能继续对话。
- 过长的 agent 请求在发送前会受 `DEEPSEEK_MAX_PROMPT_CHARS` 限制（默认 80,000 字符）：保留任务开头、最新的 tool results 和 tool adapter；
- 如果客户端已经发来了 multi-turn history，本地 recovery-history 不会重复添加；
- 空响应最多重试 `DEEPSEEK_MAX_RETRIES` 次（默认 2 次），且每次 retry 都会缩小上下文。
- 长时间生成（thinking）不会因超时被掐断：流的限制是无数据停顿上限（`DEEPSEEK_STREAM_IDLE_TIMEOUT_MS`，默认 60 秒）和总时长上限 `DEEPSEEK_STREAM_MAX_MS`（10 分钟）。

显式指定 agent/session：

```bash
curl -X POST http://localhost:9655/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-agent-session: my-agent" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}'
```

查看活跃 sessions：

```bash
curl http://localhost:9655/v1/sessions
```

重置一条 session：

```bash
curl -X POST "http://localhost:9655/reset-session?agent=my-agent"
```

重置所有 sessions：

```bash
curl -X POST "http://localhost:9655/reset-session?agent=all"
```

为什么 DeepSeek Web 里还是会出现聊天记录：proxy 走的是内部 Web Chat API，而 DeepSeek 会在服务端保存真实的 chat sessions。对 web-proxy 来说这是正常的。session reuse 的目标是：不无谓地制造新聊天，只在 chain 过期/损坏时干净地 reset。

---

## 👥 Multi-account pool

可以接入多个 auth 文件。正确的模型是 sticky account per agent/session——proxy 不会在一条活跃的 DeepSeek 会话中途切换账号。如果账号收到 `401/403/429` 并进入 cooldown，该 session 会被安全重置，新请求可以转到另一个可用账号。

方式 1——auth 文件目录：

```bash
mkdir -p accounts
cp deepseek-auth-main.json accounts/main.json
cp deepseek-auth-backup.json accounts/backup.json
chmod 600 accounts/*.json
DEEPSEEK_AUTH_DIR=./accounts NON_INTERACTIVE=1 npm start
```

方式 2——文件列表：

```bash
DEEPSEEK_AUTH_PATH="./accounts/main.json,./accounts/backup.json" NON_INTERACTIVE=1 npm start
```

pool 的工作方式：

- 新的 agent/session 以 round-robin 方式获得一个可用账号；
- 选定的账号会固定绑定该 session（`sticky`）；
- 出现 `401`、`403`、`429` 时账号进入 cooldown，请求会在另一个就绪账号上重试；
- DeepSeek 返回的 "Too many messages" 也视为 rate limit：账号进入短 cooldown（`DEEPSEEK_RATE_LIMIT_COOLDOWN_MS`，默认 60 秒）；如果没有其他账号，客户端会收到带 `Retry-After` 的 `429`；
- 如果 sticky 账号的 session 进入了 cooldown，旧的 DeepSeek 会话会被重置，以免反复撞击被限流/已过期的账号；
- 账号状态可在 `/health` 中查看，不包含 auth 文件路径和文件名；
- auth 文件权限应保持 `0600`。

配置 cooldown：

```bash
DEEPSEEK_ACCOUNT_COOLDOWN_MS=600000 npm start
```

---

## 🔑 控制台授权的设想

PR #3 中的密码流程可以做，但更安全的做法是不保存密码、也不把它设为默认。合理的实现方式：

1. `npm run auth:console` 通过 hidden prompt 询问 email/手机号和密码。
2. 密码只保留在进程内存中，不写入文件/logs/history。
3. 脚本通过 `fetch`/CDP 复现 Web login 流程：拿到 captcha/verify challenge，把链接/验证码交给用户，等待确认。
4. 登录成功后只保存标准格式的 `deepseek-auth.json`。
5. 如果 DeepSeek 要求 captcha/2FA，脚本应如实提示「打开链接、完成验证、按 Enter」，而不是试图绕过防护。
6. 对 VPS 来说，更适合 `auth:console --no-save-password --output deepseek-auth.json` 模式。

最小的安全 MVP：console auth 只做交互式，不支持通过 env 传密码。可接受的 automation 方案：`DEEPSEEK_EMAIL=... npm run auth:console`，但密码仍然通过 hidden prompt 输入。

---

## ✅ 验证运行

```bash
curl http://localhost:9655/
curl http://localhost:9655/v1/models
curl http://localhost:9655/v1/model-capabilities
```

一切正常时，`/health` 会返回服务器状态、支持的 aliases 列表，以及 `config_ready: true`。

---

## 🧪 请求示例

### Chat Completions

```bash
curl -X POST http://localhost:9655/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat",
    "messages": [{"role": "user", "content": "你好！用一句话回答。"}],
    "stream": false
  }'
```

### Reasoning

```bash
curl -X POST http://localhost:9655/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-reasoner",
    "messages": [{"role": "user", "content": "简短回答：为什么天空是蓝色的？"}],
    "stream": false
  }'
```

当 `stream: true` 时，普通回答（请求中没有 `tools`）会随着 DeepSeek
的生成实时传给客户端：先是思考过程，然后是正文。如果请求中包含
`tools`，回答可能是一个工具调用，因此 proxy 会等它全部生成完再一次性
返回，等待期间每隔 `DEEPSEEK_STREAM_KEEPALIVE_MS`（10 秒）发送一条
SSE 注释 `: keep-alive`，避免客户端因超时断开连接。流已经开始之后
发生的错误，会以流内 `error` 事件的形式返回（OpenAI 和 Anthropic
SDK 会把它转成异常）；流开始之前的错误则返回普通 HTTP 状态码。

对于 reasoning 模型，API 会把思考链与最终回答分开返回：

- non-stream：`choices[0].message.reasoning_content`
- stream：`choices[0].delta.reasoning_content`
- usage：`usage.completion_tokens_details.reasoning_tokens`

`reasoning_tokens` 是根据提取到的 DeepSeek Web `THINK` 文本做的近似估算，因为 web stream 不会单独返回官方的 reasoning token usage。

### Web search

```bash
curl -X POST http://localhost:9655/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat-search",
    "messages": [{"role": "user", "content": "找一个关于 DeepSeek 的最新事实并简短回答。"}],
    "stream": false
  }'
```

### Streaming

```bash
curl -N -X POST http://localhost:9655/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat",
    "messages": [{"role": "user", "content": "讲一个简短的笑话。"}],
    "stream": true
  }'
```

### Anthropic Messages API

```bash
curl -X POST http://localhost:9655/v1/messages \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat",
    "max_tokens": 512,
    "messages": [{"role": "user", "content": "只回答 OK"}],
    "stream": false
  }'
```

Claude Code 可以直接指向这个 backend：

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:9655"
export ANTHROPIC_AUTH_TOKEN="dummy-key"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude --model deepseek-chat
```

### OpenAI Responses API

```bash
curl -X POST http://localhost:9655/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-chat",
    "input": "只回答 OK",
    "stream": false
  }'
```

### Tool calling

FreeDeepseekAPI 接受：

- OpenAI `tools`；
- Anthropic `tools`；
- Responses API function tools。

proxy 会要求 DeepSeek 返回严格的 JSON tool call，但也能解析以下 fallback 格式：

- `TOOL_CALL:`
- 带显式 `tool_call`、`tool_calls` 或 `function_call` 信封的 fenced JSON
- `<tool_call>...</tool_call>`
- DeepSeek DSML（`<｜DSML｜tool_calls>...`）以及 Web 变体 `<｜｜DSML｜｜ Tool Calls>`

解析时会修正模型常见的错误：Windows 路径中未转义的反斜杠
（`"C:\git\src\index.ts"`），以及字符串参数中真实的换行符。其他语言
的代码块（```` ```csharp ````、```` ```python ````）永远不会被当作
tool call。

---

## 🧠 模型

`GET /v1/models` 只返回当前已验证、能通过这个 proxy 正常工作的 aliases。

### DeepSeek Web 统一模式（自 2026-09-10 起）

2026 年 9 月 10 日，DeepSeek 把网页聊天中的「快速」「专家」和
「识别」模式合并为一个基于 **DeepSeek-V4.1-Flash** 模型的智能模式，
并于 9 月 14 日停用了 V4 Pro。模型切换器已不存在，只剩下
「深度思考」（`thinking_enabled`）和「搜索」（`search_enabled`）
两个开关（#31）。

因此现在所有 aliases 向 Web API 发送的都是同一个
`model_type: "default"`，区别仅在于这两个开关。旧名称
（`deepseek-expert`、`deepseek-v4-pro` 等）予以保留，以免破坏客户端
配置，并在 `/v1/model-capabilities` 中标记为 `deprecated`。如果
DeepSeek 再次更改 `model_type` 的取值，可以通过
`DEEPSEEK_MODEL_TYPE` 覆盖（设为空值表示不发送该字段）。

### 可用的 aliases

| Alias | 深度思考 | Web search | 说明 |
| --- | --- | --- | --- |
| `deepseek-chat` | 否 | 否 | 基础 chat |
| `deepseek-default` | 否 | 否 | 兼容 alias |
| `deepseek-v4-flash` | 否 | 否 | 官方 API 的名称 |
| `deepseek-v4.1-flash` | 否 | 否 | 网页聊天当前的模型 |
| `deepseek-v3` | 否 | 否 | 已过时的 alias |
| `deepseek-reasoner` | 是 | 否 | `thinking_enabled=true` |
| `deepseek-r1` | 是 | 否 | R1 兼容 alias |
| `deepseek-chat-search` | 否 | 是 | web search |
| `deepseek-default-search` | 否 | 是 | web search alias |
| `deepseek-reasoner-search` | 是 | 是 | reasoning + search |
| `deepseek-r1-search` | 是 | 是 | R1 兼容 + search |
| `deepseek-expert` | 是 | 否 | 已过时：「专家」已并入统一模式 |
| `deepseek-v4-pro` | 是 | 否 | 已过时：V4 Pro 已停用，由 V4.1-Flash 应答 |
| `deepseek-expert-search` | 是 | 是 | 已过时的 alias，现在可用 |

### 图片（已在真实 DeepSeek Web API 上验证）

2026 年 10 月 7 日，已在真实 DeepSeek Web API 上验证通过
`deepseek-vision` 传递 PNG/JPEG：multipart upload、文件处理状态从
`PENDING` 经 `PARSING` 到 `SUCCESS`、在 completion 中引用 file ID，
以及包含可读文字、颜色和元素位置的视觉回答。接近正方形的矩形被模型
称为正方形，因此形状识别的准确性需要针对具体任务自行验证。图片上传
默认开启。如需禁止向 DeepSeek 发送图片，请显式设置
`DEEPSEEK_IMAGE_UPLOAD=0`：

```bash
DEEPSEEK_IMAGE_UPLOAD=0 npm start
```

- 接受内嵌图片：OpenAI `image_url` / Responses `input_image` 的
  `data:image/...;base64,...` 形式，以及 Anthropic `image` 的
  `source.type: "base64"` 形式（包括位于 `tool_result` 内部的）；
- `https://...` 链接不会被下载（SSRF 防护）——模型只能看到地址；
- 支持 PNG、JPEG、WebP 和 GIF；其他格式（例如 SVG）会保留为文本标记；
- 已打开的聊天只上传新消息中的图片，新聊天上传对话中最近的
  `DEEPSEEK_MAX_IMAGES`（4）张图片；单张图片上限
  `DEEPSEEK_MAX_IMAGE_BYTES`（7 MB），整个请求上限 10 MB；已上传过的
  图片不会重复上传（30 分钟缓存）；
- 如果 DeepSeek 无法处理某张图片，请求会以 `502
  image_upload_failed` 错误结束，而不是悄悄「盲答」；
- 开启上传时，`deepseek-vision` 会出现在 `/v1/models` 中（它就是
  同一个统一模式）。

当 `DEEPSEEK_IMAGE_UPLOAD=0` 时，图片会被替换为简短标记 `[Image
attached; not visible through this proxy]`；其字节不会上传到 DeepSeek。

完整映射：

```bash
curl http://localhost:9655/v1/model-capabilities
```

---

## 🔌 Endpoints

| Method | Path | 用途 |
| --- | --- | --- |
| `GET` | `/` 或 `/health` | proxy 状态 |
| `GET` | `/v1/models` | 可用的 OpenAI 兼容 aliases 列表 |
| `GET` | `/v1/model-capabilities` | aliases、真实模型、capabilities 的完整映射 |
| `POST` | `/v1/chat/completions` | OpenAI 兼容 Chat Completions |
| `POST` | `/v1/messages` | Anthropic Messages API shim |
| `POST` | `/v1/responses` | OpenAI Responses API shim |
| `GET` | `/v1/sessions` | 活跃的本地 agent sessions |
| `POST` | `/reset-session?agent=<id>` | 重置一条 session |
| `POST` | `/reset-session?agent=all` | 重置所有 sessions |

---

## 🖥 Open WebUI

Open WebUI 在 Docker 中运行时使用的 Base URL：

```text
http://host.docker.internal:9655/v1
```

本地直接运行（无 Docker）时：

```text
http://localhost:9655/v1
```

如果未设置 `PROXY_API_KEY`，API key 可以填任意值。如果设置了密钥，
客户端必须传这个密钥——proxy 会在允许访问模型、sessions 和
completions 之前校验 bearer token。

---

## 🔐 刷新登录

```bash
npm run auth
npm start
```

如果 DeepSeek 开始返回 `401`、`403`，或要求新的 PoW/session，请重新运行 `npm run auth`，刷新保存的浏览器会话。

本地授权文件不应进入 GitHub：

- `deepseek-auth.json`
- `.chrome-for-testing-profile-deepseek/`
- `.env`

它们已经加入 `.gitignore`。

---

## 🧪 测试

语法检查、unit 测试，以及针对本地 mock DeepSeek 服务器的
end-to-end 测试（不需要网络和账号；`node --test` 需要
Node.js 18.13+）：

```bash
npm test
```

针对已启动的本地 proxy 的 live smoke 测试（如果设置了
`PROXY_API_KEY`，会从环境变量读取）：

```bash
BASE_URL=http://127.0.0.1:9655 MODEL=deepseek-chat npm run test:live
```

---

## 📌 项目状态

FreeDeepseekAPI 是一个面向本地使用和集成的实验性 web-chat proxy。它依赖 DeepSeek Web Chat 当前的接口契约，因此当 DeepSeek 侧发生变化时，可能需要更新 auth/session logic 或 model mapping。

如果有什么停止工作了：

1. 通过 `npm run auth` 刷新登录；
2. 检查 `/v1/model-capabilities`；
3. 在一条新 session 上重试请求；
4. 如果问题依旧——很可能是 DeepSeek 更改了内部 Web API。

---

<p align="center">
  <strong>ForgetMeAI</strong> · <a href="https://t.me/forgetmeai">Telegram</a>
</p>
# WuxiGPT 浏览器桥接（默认）

默认后端为 WuxiGPT。在 PowerShell 中运行：

```powershell
npm start
```

无需设置 BACKEND；如要改用 DeepSeek，设置 BACKEND=deepseek。启动后，本机 API 默认位于 127.0.0.1:9655，桥接端口为 8766。
在 Chrome 扩展管理页加载 chrome-extension 目录，按网站正常登录 WuxiGPT 并保持对话页打开。
客户端选择模型 wuxigpt，接口为 /v1/chat/completions。支持文本多轮和流式响应，支持客户端函数工具调用，暂不支持图片输入。
仅在有权使用该站点并允许自动化的环境中使用；请勿向未授权客户端暴露 API。
