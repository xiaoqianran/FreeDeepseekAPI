// background.js (Service Worker)
// 轮询由 content.js 在对话页里完成，这里只负责：
//  - 安装时自动打开 wuxigpt 对话页，方便先登录、把页面准备好。

const CHAT_URL = "https://wuxigpt.wuxiapptec.com/chat";

chrome.runtime.onInstalled.addListener(() => {
  chrome.tabs.create({ url: CHAT_URL, active: true });
});
