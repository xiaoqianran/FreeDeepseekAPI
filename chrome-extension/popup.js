// DeepSeek 登录凭证导出 — 弹窗脚本

function $(id) { return document.getElementById(id); }

const WASM_URL = 'https://fe-static.deepseek.com/chat/static/sha3_wasm_bg.7b9ca65ddd.wasm';

function buildAuthJson(data) {
  // 旧版存储数据只有两个单独的 cookie。
  const legacyCookie = [];
  if (data.ds_session_id) legacyCookie.push(`ds_session_id=${data.ds_session_id}`);
  if (data.smidV2) legacyCookie.push(`smidV2=${data.smidV2}`);

  return {
    token: data.token || '',
    hif_dliq: data.hif_dliq || '',
    hif_leim: data.hif_leim || '',
    cookie: data.cookie || legacyCookie.join('; '),
    wasmUrl: WASM_URL,
  };
}

function getStatus(auth, data) {
  const checks = [
    { label: 'token', ok: !!auth.token },
    { label: 'cookie', ok: auth.cookie.includes('=') },
  ];
  // hif_* 请求头对代理而言是可选的。
  return { checks, allOk: checks.every((c) => c.ok) };
}

function render(data) {
  const auth = buildAuthJson(data);
  const preview = JSON.stringify(auth, null, 2);
  $('jsonPreview').textContent = preview;

  const { checks, allOk } = getStatus(auth, data);
  const missing = checks.filter((c) => !c.ok).map((c) => c.label);

  if (!data._lastUpdated) {
    $('status').className = 'status warn';
    $('status').textContent = '⚠️ 尚无登录凭证。在 chat.deepseek.com 页面点击“从标签页采集”';
  } else if (allOk) {
    $('status').className = 'status ok';
    $('status').textContent = '✅ 已捕获 token 和 cookie — 可以导出';
  } else {
    $('status').className = 'status warn';
    $('status').textContent = `⚠️ 缺失：${missing.join(', ')}`;
  }

  $('detail').textContent = data._lastUpdated
    ? `最后更新：${data._lastUpdated}`
    : '打开 chat.deepseek.com，然后点击“从标签页采集”';
}

function loadAuth() {
  chrome.runtime.sendMessage({ action: 'export' }, (response) => {
    if (response && response.success) render(response.auth);
    else {
      $('status').className = 'status err';
      $('status').textContent = '❌ 读取已存储的登录凭证失败';
    }
  });
}

// 采集按钮 — 从当前 DeepSeek 标签页读取 cookie + localStorage
$('btnCollect').addEventListener('click', () => {
  $('status').className = 'status warn';
  $('status').textContent = '⏳ 正在从 chat.deepseek.com 采集……';
  chrome.runtime.sendMessage({ action: 'collect' }, (response) => {
    if (response && response.success) {
      render(response.auth);
    } else {
      $('status').className = 'status err';
      $('status').textContent = '❌ ' + (response?.error || '未知错误');
    }
  });
});

// 复制 JSON 按钮
$('btnCopy').addEventListener('click', () => {
  const json = $('jsonPreview').textContent;
  navigator.clipboard.writeText(json).then(() => {
    $('btnCopy').textContent = '✅ 已复制！';
    setTimeout(() => { $('btnCopy').textContent = '📋 复制 JSON'; }, 1500);
  });
});

// 下载文件按钮
$('btnSave').addEventListener('click', () => {
  const json = $('jsonPreview').textContent;
  const blob = new Blob([json + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'deepseek-auth.json';
  a.click();
  // 同步撤销 URL 可能在下载开始前就把它取消。
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  $('btnSave').textContent = '✅ 已保存！';
  setTimeout(() => { $('btnSave').textContent = '💾 下载文件'; }, 1500);
});

// 初始加载
loadAuth();
