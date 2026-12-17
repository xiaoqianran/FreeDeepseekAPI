// DeepSeek 登录凭证导出 — 后台 Service Worker
// 从 Chrome 读取 cookie，转发内容脚本的 localStorage 数据。

const STORAGE_KEY = 'deepseek_auth';

// 读取全部 deepseek.com cookie（Web API 期望完整的浏览器 cookie
// 请求头，不只是 ds_session_id/smidV2）。
async function readCookies() {
  const cookies = await new Promise((resolve) =>
    chrome.cookies.getAll({ domain: 'deepseek.com' }, resolve)
  );
  const list = (cookies || []).filter((c) => /(^|\.)deepseek\.com$/i.test(c.domain));
  const byName = Object.fromEntries(list.map((c) => [c.name, c.value]));
  return {
    token: byName.token || '',
    ds_session_id: byName.ds_session_id || '',
    smidV2: byName.smidV2 || '',
    cookie: list.map((c) => `${c.name}=${c.value}`).join('; '),
  };
}

// DeepSeek 把 Bearer token 存在 localStorage.userToken 中，通常是形如
// {"value":"...","__version":"0"} 的 JSON。
function normalizeToken(raw) {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return String(parsed.value || parsed.token || parsed.access_token || '').trim();
    }
    if (typeof parsed === 'string') return parsed.trim();
  } catch (e) {}
  return String(raw).trim();
}

// 通过内容脚本注入读取 localStorage 值
async function readLocalStorage(tabId) {
  const keys = ['userToken', 'hif_dliq', 'hif_leim'];
  try {
    const results = await new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(
        tabId,
        { action: 'readLocalStorage', keys },
        (response) => {
          if (chrome.runtime.lastError) reject(chrome.runtime.lastError.message);
          else resolve((response && response.data) || {});
        }
      );
    });
    return results;
  } catch (e) {
    return {};
  }
}

// 查找已打开的 DeepSeek 标签页
function findDeepSeekTab() {
  return new Promise((resolve) => {
    chrome.tabs.query(
      { url: 'https://chat.deepseek.com/*' },
      (tabs) => resolve(tabs.length > 0 ? tabs[0] : null)
    );
  });
}

async function collectAndStore(tabId) {
  const cookies = await readCookies();
  let ls = {};
  if (tabId) ls = await readLocalStorage(tabId);

  const merged = {
    token: normalizeToken(ls.userToken) || cookies.token || '',
    ds_session_id: cookies.ds_session_id || '',
    smidV2: cookies.smidV2 || '',
    cookie: cookies.cookie || '',
    hif_dliq: ls.hif_dliq || '',
    hif_leim: ls.hif_leim || '',
    _lastUpdated: new Date().toISOString(),
  };

  await new Promise((resolve) =>
    chrome.storage.local.set({ [STORAGE_KEY]: merged }, resolve)
  );
  return merged;
}

// 消息处理 — 弹窗请求
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'collect') {
    findDeepSeekTab().then(async (tab) => {
      if (!tab) {
        sendResponse({ success: false, error: '没有打开的 DeepSeek 标签页' });
        return;
      }
      const auth = await collectAndStore(tab.id);
      sendResponse({ success: true, auth });
    });
    return true; // 保持通道打开以便异步回复
  }

  if (request.action === 'export') {
    chrome.storage.local.get(STORAGE_KEY, (result) => {
      sendResponse({ success: true, auth: result[STORAGE_KEY] || {} });
    });
    return true;
  }
});
