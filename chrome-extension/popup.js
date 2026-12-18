const $ = (id) => document.getElementById(id);
function badge(el, cls, txt) { el.className = "badge " + cls; el.textContent = txt; }

async function currentPort() {
  const { bridgePort } = await chrome.storage.local.get(["bridgePort"]);
  return Number(bridgePort) || 8766;
}

async function refresh() {
  const port = await currentPort();
  $("port").value = port;
  badge($("svc"), "bad", "检测中…");
  let data;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/status`, { cache: "no-store" });
    data = await r.json();
    badge($("svc"), "ok", "已连接");
  } catch (e) {
    badge($("svc"), "bad", "连不上");
    $("poll").textContent = "-";
    $("queued").textContent = "-";
    $("ago").textContent = "-";
    $("verdict").textContent =
      `扩展访问不到 127.0.0.1:${port}。多为 FreeDeepseekAPI 本机服务没起，或端口不在清单 host_permissions 内` +
      `（改端口需同步 manifest.json 并重载插件）。`;
    return;
  }
  $("queued").textContent = data.queued ?? "-";
  $("ago").textContent = (data.last_poll_ago_sec == null ? "从未" : data.last_poll_ago_sec + " 秒前");
  if (data.extension_polling) {
    badge($("poll"), "ok", "运行中");
    $("verdict").textContent = "一切正常：wuxigpt 对话页已注入并在轮询本机服务。可在 Node 侧调用 ask()。";
  } else {
    badge($("poll"), "warn", "未运行");
    $("verdict").textContent = "本机服务已连上，但对话页 content.js 没在轮询：确认已打开并登录 wuxigpt 对话页，刷新一次（F5）。";
  }
}

$("save").addEventListener("click", async () => {
  const port = Number($("port").value) || 8766;
  await chrome.storage.local.set({ bridgePort: port });
  $("verdict").textContent = `已保存端口 ${port}。注意：manifest 的 host_permissions 目前只放行 8766，` +
    `换端口请同步改 manifest.json 并在扩展页重载插件、刷新对话页。`;
});
$("retry").addEventListener("click", refresh);
refresh();
