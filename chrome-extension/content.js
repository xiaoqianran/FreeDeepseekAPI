// DeepSeek 登录凭证导出 — 内容脚本
// 在 chat.deepseek.com 上运行，读取 localStorage 值。

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'readLocalStorage') {
    const data = {};
    for (const key of request.keys) {
      try {
        data[key] = localStorage.getItem(key) || '';
      } catch (e) {
        data[key] = '';
      }
    }
    sendResponse({ data });
  }
});
