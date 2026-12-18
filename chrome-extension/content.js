(() => {
// content.js —— 注入到 wuxigpt 对话页（FreeDeepseekAPI 浏览器桥接）
// 在本页里轮询本机服务 → 取任务 → 操作 DOM → 回传结果。逻辑沿用已跑通的抓取，
// 另加：多标签身份(tabId)、当前会话标识(chatId)、以及可选的独立思考块→reasoning 拆分。

const DEFAULT_BASE = "http://127.0.0.1:8766";
const POLL_MS = 150;
let BASE = DEFAULT_BASE;
let working = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textOf = (node) => (node ? (node.innerText || node.textContent || "").trim() : "");

// 标签页稳定身份：同一标签页刷新后仍是同一条会话线程。
function getTabId() {
  let id = sessionStorage.getItem("fdaTabId");
  if (!id) { id = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem("fdaTabId", id); }
  return id;
}
// 当前会话 id：URL 形如 /chat/<uuid> 取 uuid；在 /chat（无 id）则视为 'new' 空白页。
function getChatId() {
  const m = location.pathname.match(/\/chat\/([0-9a-zA-Z_-]{4,})/);
  return m ? m[1] : "new";
}

async function loadBase() {
  try {
    const { bridgePort, bridgeBase } = await chrome.storage.local.get(["bridgePort", "bridgeBase"]);
    if (bridgeBase) BASE = bridgeBase;
    else if (bridgePort) BASE = `http://127.0.0.1:${bridgePort}`;
  } catch (_) { /* 用默认 */ }
}

function setInput(el, text) {
  el.focus();
  const isEditable = el.isContentEditable || el.getAttribute("contenteditable") != null;
  if (isEditable) {
    try {
      document.execCommand("selectAll", false, null);
      if (!document.execCommand("insertText", false, text)) { el.textContent = text; el.dispatchEvent(new Event("input", { bubbles: true })); }
    } catch (e) { el.textContent = text; el.dispatchEvent(new Event("input", { bubbles: true })); }
    return;
  }
  const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressEnter(el) {
  const e = { bubbles: true, cancelable: true, key: "Enter", code: "Enter", keyCode: 13, which: 13 };
  el.dispatchEvent(new KeyboardEvent("keydown", e));
  el.dispatchEvent(new KeyboardEvent("keypress", e));
  el.dispatchEvent(new KeyboardEvent("keyup", e));
}

function clickNewChat() {
  const leaf = [...document.querySelectorAll("div,span,button")].find((e) => e.children.length === 0 && e.textContent.trim() === "新建对话");
  const btn = leaf && leaf.closest(".chat-sidebar-item--border");
  if (btn) { btn.click(); return true; }
  return false;
}

// 从答案盒里拆出「思考块」与「正文」。thinkingSel 为空则 reasoning='' 且 reply=整盒文本。
function splitAnswer(box, thinkingSel) {
  const full = textOf(box);
  if (!thinkingSel) return { reply: full, reasoning: "" };
  const th = box.querySelector(thinkingSel);
  if (!th) return { reply: full, reasoning: "" };
  const reasoning = textOf(th);
  // 去掉思考块内容得到正文（尽量稳妥：按节点文本替换一次）。
  let reply = reasoning ? full.replace(reasoning, "").trim() : full;
  return { reply, reasoning };
}

// 仅去掉独立工具代码块的界面文字。带解释的示例仍作为普通回复。
function toolReply(box, reply) {
  const blocks = box.querySelectorAll("pre code");
  if (blocks.length !== 1) return reply;
  const code = textOf(blocks[0]);
  const rawTool = /^<raw_tool\b/i.test(code);
  if (!rawTool && !/^\{\s*"(?:tool_calls?|function_call)"\s*:/.test(code)) return reply;
  const index = reply.indexOf(code);
  if (index < 0) return reply;
  const before = reply.slice(0, index).trim();
  const after = reply.slice(index + code.length).trim();
  const toolbar = /^(?:json|tool_calls?|raw_tool|复制(?:代码)?|copy(?: code)?)$/i;
  return [before, after].every(s => !s || s.split(/\r?\n/).every(line => toolbar.test(line.trim())))
    ? (rawTool ? blocks[0].textContent.trim() : code) : reply;
}

async function doAsk(task, send) {
  const sel = task.selectors || {};
  const inputSel = sel.input || "textarea.chat-textarea";
  const sendSel = sel.send || null;
  const messagesSel = sel.messages || ".chat_answer_box";
  const thinkingSel = sel.thinking || null;
  const timeoutMs = (task.timeoutSec || 180) * 1000;
  const stableMs = task.stableMs || 2000;

  if (task.newChat) {
    if (!clickNewChat()) return send({ ok: false, done: true, error: "找不到新建对话按钮" });
    await sleep(1500);
    if (getChatId() !== "new") return send({ ok: false, done: true, error: "未确认进入新建对话" });
  }

  const input = document.querySelector(inputSel);
  if (!input) return send({ ok: false, done: true, chatId: getChatId(), error: "找不到输入框: " + inputSel });

  const lastNode = () => { const n = document.querySelectorAll(messagesSel); return n.length ? n[n.length - 1] : null; };
  const beforeCount = document.querySelectorAll(messagesSel).length;
  const beforeText = textOf(lastNode());

  setInput(input, task.prompt || "");
  await sleep(250);
  let sent = false;
  if (sendSel) { const b = document.querySelector(sendSel); if (b) { b.click(); sent = true; } }
  if (!sent) pressEnter(input);

  const stream = !!task.stream;
  const isTransient = (s) => !s || /^(正在思考|思考中|生成中|加载中|Thinking|Loading|Wait)/i.test(s) || /^[._…\s]+$/.test(s);
  const start = Date.now();
  let lastText = "", lastChange = Date.now(), sentReply = "";
  while (Date.now() - start < timeoutMs) {
    await sleep(POLL_MS);
    const box = lastNode();
    const nowCount = document.querySelectorAll(messagesSel).length;
    const raw = textOf(box);
    const isNew = nowCount > beforeCount || (raw && raw !== beforeText);
    if (isNew && raw) {
      if (raw !== lastText) {
        lastText = raw; lastChange = Date.now();
        if (stream) {
          const { reply, reasoning } = splitAnswer(box, thinkingSel);
          // 仅回传「非思考态、且正文严格是已发送文本的前缀扩展」的中间快照，
          // 避免思考态/整段重排导致乱序或重复。
          if (!isTransient(reply) && reply.length > sentReply.length && reply.startsWith(sentReply)) {
            sentReply = reply;
            await send({ ok: true, done: false, reply, reasoning, chatId: getChatId() });
          }
        }
      } else if (Date.now() - lastChange >= stableMs) {
        // 工具模式仅在生成结束后读取最终正文，避免暂停时提交半截参数。
        if (task.tools) {
          const stop = document.querySelector(sel.stop || 'button[aria-label*="停止生成"],button[aria-label*="Stop generating" i]');
          if (stop?.getClientRects().length || box.getAttribute("aria-busy") === "true" ||
              document.querySelector(inputSel)?.disabled) continue;
          if (Date.now() - lastChange < Math.max(stableMs, 3000)) continue;
        }
        if (!isTransient(raw)) {
          const { reply, reasoning } = splitAnswer(box, thinkingSel);
          if (!isTransient(reply)) return send({ ok: true, done: true, reply: task.tools ? toolReply(box, reply) : reply, reasoning, chatId: getChatId() });
        }
      }
    }
  }
  return send({ ok: false, done: true, error: "等待回复超时", partial: lastText, chatId: getChatId() });
}

function snapshot() {
  const pick = (el) => ({ tag: el.tagName.toLowerCase(), id: el.id || "", cls: (typeof el.className === "string") ? el.className.slice(0, 140) : "", ph: el.placeholder || "", editable: !!(el.isContentEditable || el.getAttribute("contenteditable") != null), txt: (el.innerText || el.value || "").trim().slice(0, 40) });
  const inputs = [...document.querySelectorAll("textarea, input[type=text], [contenteditable=true]")].slice(0, 12).map(pick);
  const buttons = [...document.querySelectorAll("button, [role=button]")].slice(0, 40).map(pick).filter((b) => b.txt || b.cls);
  const containers = [...document.querySelectorAll("[class*=message],[class*=chat],[class*=reply],[class*=answer],[class*=bubble]")].slice(0, 15).map(pick);
  const blocks = [];
  for (const el of document.querySelectorAll("div,p,section,span,li")) {
    const t = (el.innerText || "").trim();
    if (t.length >= 20 && t.length <= 600 && el.children.length <= 3) blocks.push({ tag: el.tagName.toLowerCase(), cls: (typeof el.className === "string" ? el.className : "").slice(0, 140), txt: t.slice(0, 60) });
    if (blocks.length >= 80) break;
  }
  return { inputs, buttons, containers, blocks };
}

async function runTask(task, send) {
  if (task.action === "ask") return await doAsk(task, send);
  if (task.action === "snapshot") return send({ ok: true, done: true, data: snapshot(), chatId: getChatId() });
  if (task.action === "ping") return send({ ok: true, done: true, reply: "pong", href: location.href, chatId: getChatId() });
  return send({ ok: false, done: true, error: "unknown action: " + task.action });
}

async function postResult(body) {
  try {
    await fetch(BASE + "/result", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) { console.warn("[content] postResult failed:", e); }
}

async function poll() {
  if (!chrome.runtime?.id || working) return;
  working = true;
  try {
    const resp = await fetch(`${BASE}/poll?tab=${encodeURIComponent(getTabId())}&chat=${encodeURIComponent(getChatId())}`, { cache: "no-store" });
    if (resp.status === 200) {
      const task = await resp.json();
      if (task && task.id) {
        const send = (body) => postResult(Object.assign({ id: task.id }, body));
        try { await runTask(task, send); }
        catch (e) { send({ ok: false, done: true, error: String(e) }); }
      }
    }
  } catch (e) {
    // 服务未起/被拦，安静重试
  } finally {
    working = false;
  }
}

if (!window.__fdaWuxigptBotLoaded) {
  window.__fdaWuxigptBotLoaded = true;
  loadBase().then(() => {
    setInterval(poll, POLL_MS);
    console.log("[content] FreeDeepseekAPI wuxigpt bridge polling", BASE);
  });
}

})();
