// Service Worker：打开侧边栏、管理后台音频引擎（offscreen document）、消息路由与设置存储。
const OFFSCREEN_PATH = 'offscreen.html';

// ── 侧边栏入口（点击工具栏图标 / 右键菜单） ──
function enablePanelBehavior() {
  try {
    const p = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    if (p && p.catch) p.catch(() => {});
  } catch (e) {}
}

function openStandalone() {
  try {
    chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html?standalone=1') });
  } catch (e) {}
}

function openPanel(windowId, tabId) {
  try {
    const opts = {};
    if (tabId !== undefined && tabId !== null) opts.tabId = tabId;
    else if (windowId !== undefined && windowId !== null) opts.windowId = windowId;
    const p = chrome.sidePanel.open(opts);
    if (p && p.catch) {
      p.catch(() => {
        if (tabId !== undefined && tabId !== null && windowId !== undefined && windowId !== null) {
          openPanel(windowId);
        } else {
          openStandalone();
        }
      });
    }
  } catch (e) {
    openStandalone();
  }
}

enablePanelBehavior();

chrome.runtime.onInstalled.addListener(() => {
  enablePanelBehavior();
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({ id: 'bk-open-panel', title: '打开 B站跟唱助手设置', contexts: ['action'] });
    });
  } catch (e) {}
});

chrome.runtime.onStartup.addListener(() => {
  enablePanelBehavior();
});

chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.windowId !== undefined) openPanel(tab.windowId, tab.id);
  else openStandalone();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'bk-open-panel') return;
  if (tab && tab.windowId !== undefined) openPanel(tab.windowId, tab.id);
  else {
    chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
      const t = tabs && tabs[0];
      if (t && t.windowId !== undefined) openPanel(t.windowId, t.id);
      else openStandalone();
    });
  }
});

// ── offscreen 音频引擎管理 ──
let creatingOffscreen = null;

async function hasOffscreen() {
  try {
    if (chrome.runtime.getContexts) {
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      return Array.isArray(ctxs) && ctxs.length > 0;
    }
  } catch (e) {}
  return false;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = (async () => {
      try {
        await chrome.offscreen.createDocument({
          url: OFFSCREEN_PATH,
          reasons: ['USER_MEDIA'],
          justification: '采集麦克风音频，在本机进行音高分析与跟唱评分',
        });
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (!/single offscreen|already exists|Only a single/i.test(msg)) throw e;
      }
    })().finally(() => {
      creatingOffscreen = null;
    });
  }
  await creatingOffscreen;
}

function rawSend(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message, transportError: true });
          return;
        }
        resolve(resp || { ok: true });
      });
    } catch (e) {
      resolve({ ok: false, error: String(e), transportError: true });
    }
  });
}

async function sendToOffscreen(msg, retries = 8) {
  let last = { ok: false, error: 'offscreen 未响应' };
  for (let i = 0; i < retries; i++) {
    const resp = await rawSend({ ...msg, to: 'offscreen' });
    if (resp && !resp.transportError) return resp;
    last = resp;
    await new Promise((r) => setTimeout(r, 150));
  }
  return { ok: false, error: (last && last.error) || 'offscreen 未响应' };
}

// ── 设置读写 ──
async function readSettings() {
  const got = await chrome.storage.local.get(['bkDeviceId', 'bkRefThreshold', 'bkScoreOn', 'bkMicMonitor', 'bkMicMonitorVol']);
  const volRaw = Number(got.bkMicMonitorVol);
  const vol = Number.isFinite(volRaw) ? Math.max(0, Math.min(100, Math.round(volRaw))) : 50;
  return {
    deviceId: got.bkDeviceId || '',
    threshold: Number(got.bkRefThreshold) === 50 ? 50 : 100,
    scoringOn: got.bkScoreOn !== false,
    monitor: got.bkMicMonitor === true,
    monitorVol: vol,
  };
}

const OPTION_KEYS = {
  bkDeviceId: 'bkDeviceId',
  bkRefThreshold: 'bkRefThreshold',
  bkScoreOn: 'bkScoreOn',
  bkMicMonitor: 'bkMicMonitor',
  bkMicMonitorVol: 'bkMicMonitorVol',
};

async function pushSettingsToOffscreen() {
  if (!(await hasOffscreen())) return;
  const settings = await readSettings();
  await sendToOffscreen({ type: 'applySettings', settings });
}

// ── 已注册的 B 站标签页（用于把后台状态/进度推送给页面悬浮窗） ──
const registeredTabs = new Set();

chrome.tabs.onRemoved.addListener((tabId) => {
  registeredTabs.delete(tabId);
});

function relayToTabs(kind, payload) {
  for (const tabId of Array.from(registeredTabs)) {
    try {
      chrome.tabs.sendMessage(tabId, { type: kind, data: payload }).catch(() => {});
    } catch (e) {}
  }
}

function relayToUi(kind, payload) {
  try {
    chrome.runtime.sendMessage({ to: 'ui', type: kind, data: payload }, () => void chrome.runtime.lastError);
  } catch (e) {}
}

// ── 消息路由 ──
const OFFSCREEN_ACTIONS = new Set([
  'updateVideo',
  'startKaraoke',
  'generateRef',
  'generateStem',
  'setPlaybackMode',
  'micStart',
  'micPause',
  'micResume',
  'micStop',
  'restartMic',
  'reloadRef',
  'clearRef',
  'getTrackConfig',
  'getState',
  'resetScore',
  'toggleRecord',
  'applySettings',
  'pageLeave',
]);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== 'bg') return;
  // 任意来自 B 站页面的消息都会刷新标签页注册（Service Worker 可能被回收重启）
  if (sender.tab && sender.tab.id !== undefined) registeredTabs.add(sender.tab.id);
  (async () => {
    try {
      if (msg.type === 'registerTab') {
        if (sender.tab && sender.tab.id !== undefined) registeredTabs.add(sender.tab.id);
        return { ok: true };
      }
      if (msg.type === 'getSettings') {
        return { ok: true, settings: await readSettings() };
      }
      if (msg.type === 'setOption') {
        if (msg.name && Object.prototype.hasOwnProperty.call(OPTION_KEYS, msg.name)) {
          await chrome.storage.local.set({ [msg.name]: msg.value });
          await pushSettingsToOffscreen();
          return { ok: true };
        }
        return { ok: false, error: '未知设置项' };
      }
      if (msg.type === 'getStorage') {
        const keys = Array.isArray(msg.keys) ? msg.keys : [];
        return { ok: true, data: await chrome.storage.local.get(keys) };
      }
      if (msg.type === 'openSettings') {
        if (sender.tab && sender.tab.windowId !== undefined) openPanel(sender.tab.windowId, sender.tab.id);
        else openStandalone();
        return { ok: true };
      }
      if (msg.type === 'relay') {
        const kind = msg.kind;
        const payload = msg.payload;
        relayToTabs(kind, payload);
        if (kind !== 'bkSaveWavChunk') relayToUi(kind, payload);
        return { ok: true };
      }
      if (OFFSCREEN_ACTIONS.has(msg.type)) {
        await ensureOffscreen();
        return await sendToOffscreen(msg);
      }
      return { ok: false, error: `unknown action: ${msg.type}` };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  })().then(sendResponse);
  return true;
});
