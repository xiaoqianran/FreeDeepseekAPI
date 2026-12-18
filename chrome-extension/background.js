const CHAT_URL = "https://wuxigpt.wuxiapptec.com/chat";
const RETRY = "wuxigpt-reconnect";
let opening;
let listening;

async function prepareChat(reason) {
  const browser = navigator.userAgentData?.brands?.map(b => b.brand).join(", ") || navigator.userAgent;
  console.info("[WuxiGPT]", { browser, reason, extensionId: chrome.runtime.id });
  const tabs = await chrome.tabs.query({ url: CHAT_URL + "*" });
  const tab = tabs.find(t => /^\/chat(?:\/|$)/.test(new URL(t.url).pathname));
  if (!tab) {
    await chrome.tabs.create({ url: CHAT_URL, active: false });
  } else if (tab.discarded) {
    await chrome.tabs.reload(tab.id);
  } else if (tab.status === "complete") {
    // 扩展重载后旧页面的脚本会失效。重新注入时由页面标记去重，保留草稿。
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  }
}

function ensureChat(reason) {
  if (!opening) opening = prepareChat(reason)
    .catch(err => console.warn("[WuxiGPT]", err))
    .finally(() => { opening = null; });
  return opening;
}

// 只等待通知，不领取任务。服务离线或后台休眠后由闹钟恢复。
async function listen() {
  const { bridgeBase, bridgePort } = await chrome.storage.local.get(["bridgeBase", "bridgePort"]);
  const base = bridgeBase || "http://127.0.0.1:" + (bridgePort || 8766);
  while (true) {
    const response = await fetch(base + "/wake", {
      headers: { "X-WuxiGPT-Wake": "1" }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(26000)
    });
    if (response.status === 204) continue;
    if (response.status !== 200 || (await response.json()).wake !== true) return;
    await ensureChat("request");
  }
}

function connect() {
  if (!listening) listening = listen().catch(() => {}).finally(() => { listening = null; });
}

function start(reason) {
  ensureChat(reason);
  chrome.alarms.create(RETRY, { periodInMinutes: 0.5 });
  connect();
}

chrome.runtime.onInstalled.addListener(({ reason }) => start(reason));
chrome.runtime.onStartup.addListener(() => start("startup"));
chrome.alarms.onAlarm.addListener(({ name }) => { if (name === RETRY) connect(); });
