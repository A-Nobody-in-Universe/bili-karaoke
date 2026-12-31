// 侧边栏（可选设置面板）：显示后台音频引擎状态，调整麦克风设备、阈值、评分开关、参考生成/导入、录音与历史。
// 麦克风采集与评分在 offscreen 后台文档中运行，关闭侧边栏不会中断。
import { hzToNote, dbToPercent } from './shared/audio-core.js';
import { parseReference } from './shared/ref-score.js';
import { saveRefRecord, loadRefRecord } from './shared/ref-store.js';

const $ = (id) => document.getElementById(id);
const els = {
  videoStatus: $('video-status'),
  connDot: $('conn-dot'),
  deviceSelect: $('device-select'),
  btnRefresh: $('btn-refresh'),
  btnMic: $('btn-mic'),
  micMonitor: $('mic-monitor'),
  micMonitorVol: $('mic-monitor-vol'),
  micMonitorPct: $('mic-monitor-pct'),
  micMsg: $('mic-msg'),
  levelDb: $('level-db'),
  levelFill: $('level-fill'),
  peakText: $('peak-text'),
  pitchText: $('pitch-text'),
  scoreCheck: $('score-check'),
  scoreCov: $('score-cov'),
  scoreStab: $('score-stab'),
  scoreTotal: $('score-total'),
  scoreGrade: $('score-grade'),
  scoreHit: $('score-hit'),
  scoreDiag: $('score-diag'),
  refMode: $('ref-mode'),
  btnRefGen: $('btn-ref-gen'),
  refGenMsg: $('ref-gen-msg'),
  btnRefImport: $('btn-ref-import'),
  refFile: $('ref-file'),
  btnRefClear: $('btn-ref-clear'),
  refThreshold: $('ref-threshold'),
  refInfo: $('ref-info'),
  btnReset: $('btn-reset'),
  btnSave: $('btn-save'),
  btnRec: $('btn-rec'),
  recTime: $('rec-time'),
  recMsg: $('rec-msg'),
  historyList: $('history-list'),
  btnClearHistory: $('btn-clear-history'),
};

const BILI_URL_RE = /^https:\/\/(www\.|m\.)?bilibili\.com\//;
const STANDALONE = new URLSearchParams(location.search).get('standalone') === '1';

// ── 状态 ──
let state = null;
let micOn = false;
let micPaused = false;
let recording = false;
let lastUpdate = { levelDb: -90, peakDb: -90, pitch: { f0: null, clarity: 0, voiced: false }, score: null, ref: null, mode: 'plain' };
let currentVideo = { hasVideo: false, key: '', title: '', playing: false, url: '' };
let lastAutoSavedKey = '';
let deviceLoaded = false;

function log(...args) {
  try {
    console.log('[BiliKaraoke]', ...args);
  } catch (e) {}
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function setMicMsg(text) {
  els.micMsg.textContent = text;
}

function monitorVolume() {
  const v = Math.round(Number(els.micMonitorVol.value));
  return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 70;
}

function monitorGain(vol) {
  return Math.max(0, Math.min(100, vol)) / 100;
}

function updateMonitorUi() {
  const vol = monitorVolume();
  els.micMonitorVol.disabled = !els.micMonitor.checked;
  els.micMonitorPct.textContent = `${vol}%`;
}

function bgRequest(type, payload) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ to: 'bg', type, ...(payload || {}) }, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(resp || { ok: false, error: '无响应' });
      });
    } catch (e) {
      resolve({ ok: false, error: String(e) });
    }
  });
}

// ── 设备列表 ──
async function refreshDevices() {
  const got = await chrome.storage.local.get('bkDeviceId');
  const saved = got.bkDeviceId || '';
  let devices = [];
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    devices = all.filter((d) => d.kind === 'audioinput');
  } catch (e) {}
  els.deviceSelect.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = '系统默认输入';
  els.deviceSelect.appendChild(def);
  const seen = new Set();
  devices.forEach((d, i) => {
    if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications' || seen.has(d.deviceId)) return;
    seen.add(d.deviceId);
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `麦克风 ${i + 1}`;
    els.deviceSelect.appendChild(o);
  });
  els.deviceSelect.value = saved;
  if (els.deviceSelect.value !== saved) els.deviceSelect.value = '';
  deviceLoaded = true;
}

// ── 状态应用 ──
function updateRefUi(s) {
  const active = !!(s && s.refActive);
  els.refMode.textContent = active ? '参考模式' : '无参考';
  els.refMode.classList.toggle('on', active);
  els.btnRefClear.disabled = !active;
  const meta = s && s.refMeta;
  if (active && meta) {
    const secs = Math.max(0, Math.round(meta.duration || 0));
    const voiced = Math.round((meta.voicedRatio || 0) * 100);
    els.refInfo.textContent = `已加载：${meta.filename || meta.title || '参考曲线'} · 时长 ${fmtTime(secs)} · 有声占比 ${voiced}% · 绑定 ${meta.key || ''}`;
  } else if (currentVideo.key) {
    els.refInfo.textContent = '当前视频暂无参考（无参考评分）。可直接在 B 站页面点「我要唱歌」一键生成，或在下方生成/导入文件；参考绑定到该视频，下次打开自动生效。';
  } else {
    els.refInfo.textContent = '当前为无参考评分。请先打开 B 站视频页，再生成/导入参考。';
  }
}

function applyState(s) {
  if (!s) return;
  state = s;
  micOn = !!s.micOn;
  micPaused = !!s.micPaused;
  recording = !!s.recording;
  lastUpdate = {
    levelDb: Number(s.levelDb) || -90,
    peakDb: Number(s.peakDb) || -90,
    pitch: s.pitch || { f0: null, clarity: 0, voiced: false },
    score: s.score || null,
    ref: s.ref || null,
    mode: s.mode || 'plain',
  };
  if (typeof s.scoringOn === 'boolean') els.scoreCheck.checked = s.scoringOn;
  els.btnMic.textContent = micOn ? '关闭麦克风' : '开启麦克风';
  els.btnMic.classList.toggle('on', micOn);
  els.btnRec.disabled = !micOn;
  els.btnRec.textContent = recording ? '停止录音' : '开始录音';
  els.btnRec.classList.toggle('on', recording);
  if (s.micError) setMicMsg(`麦克风不可用：${s.micError}`);
  else if (micPaused) setMicMsg('视频已暂停：麦克风已自动关闭，继续播放视频会自动重新开启。');
  else if (micOn) setMicMsg('麦克风已开启（后台采集，关闭侧边栏不会中断）');
  else setMicMsg('麦克风未开启。可直接在 B 站页面点「我要唱歌」，或点上方按钮开启。');
  if (recording) els.recMsg.textContent = '录音中…（停止后保存到浏览器下载目录）';
  updateRefUi(s);
  updateRecTime();
}

function updateRecTime() {
  const sec = recording && state ? Number(state.recSeconds) || 0 : 0;
  els.recTime.textContent = fmtTime(sec);
}

// ── 视频状态轮询 ──
async function findBiliTab() {
  try {
    const tabs = await chrome.tabs.query({});
    const bili = tabs.filter((t) => t && t.url && BILI_URL_RE.test(t.url));
    if (!bili.length) return null;
    return bili.find((t) => t.active) || bili.find((t) => t.audible) || bili[0];
  } catch (e) {
    return null;
  }
}

function applyVideoState(st, tab, standaloneNoTab) {
  const prev = currentVideo;
  const hasVideo = !!(st && st.hasVideo);
  const key = hasVideo ? st.videoKey : '';
  const playing = !!(hasVideo && st.playing);
  if (key !== prev.key) {
    if (prev.key && prev.key !== lastAutoSavedKey) autoSaveScore(prev.title, prev.key);
  }
  currentVideo = {
    hasVideo,
    key,
    title: hasVideo ? st.title || 'B站视频' : '',
    playing,
    url: tab && tab.url && BILI_URL_RE.test(tab.url) ? tab.url : '',
  };
  if (key !== prev.key) updateRefUi(state);
  if (!tab) {
    els.videoStatus.textContent = standaloneNoTab
      ? '未检测到 B 站视频页：请打开一个 B 站视频标签页（本模式自动跟随）'
      : '未找到活动标签页';
    els.connDot.classList.remove('live');
  } else if (!tab.url || !BILI_URL_RE.test(tab.url)) {
    els.videoStatus.textContent = '当前标签页不是 B 站视频页（侧边栏跟随当前标签页）';
    els.connDot.classList.remove('live');
  } else if (!hasVideo) {
    els.videoStatus.textContent = '当前页面未检测到视频（请打开具体视频页）';
    els.connDot.classList.remove('live');
  } else {
    els.videoStatus.textContent = `${playing ? '播放中' : '已暂停'}：${currentVideo.title}`;
    els.connDot.classList.add('live');
  }
}

async function pollVideo() {
  let tab = null;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (e) {}
  let standaloneNoTab = false;
  if (!(tab && tab.url && BILI_URL_RE.test(tab.url)) && STANDALONE) {
    const biliTab = await findBiliTab();
    if (biliTab) tab = biliTab;
    else {
      tab = null;
      standaloneNoTab = true;
    }
  }
  if (!tab || !tab.url || !BILI_URL_RE.test(tab.url)) {
    applyVideoState(null, tab, standaloneNoTab);
    return;
  }
  let st = null;
  try {
    st = await chrome.tabs.sendMessage(tab.id, { type: 'bkGetState' });
  } catch (e) {
    st = null;
  }
  applyVideoState(st, tab, false);
}

// ── 历史成绩 ──
function makeEntry(sc) {
  const entry = {
    title: currentVideo.title || '未连接视频',
    key: currentVideo.key || '',
    total: Math.round(sc.total),
    coverage: Math.round(sc.coverage),
    stability: Math.round(sc.stability),
    grade: sc.grade,
    mode: sc.mode || 'plain',
    ts: Date.now(),
  };
  if (sc.mode === 'ref') entry.accuracy = Math.round(sc.accuracy);
  return entry;
}

async function addHistory(entry) {
  const got = await chrome.storage.local.get('bkHistory');
  const list = Array.isArray(got.bkHistory) ? got.bkHistory : [];
  list.unshift(entry);
  await chrome.storage.local.set({ bkHistory: list.slice(0, 20) });
  renderHistory();
}

function autoSaveScore(title, key) {
  const sc = lastUpdate.score;
  if (!sc || !sc.hasScore || sc.voicedFrames <= 0) return;
  lastAutoSavedKey = key;
  addHistory({ ...makeEntry(sc), title: title || 'B站视频' });
}

async function saveScoreManual() {
  const sc = lastUpdate.score;
  if (!sc || !sc.hasScore || sc.voicedFrames <= 0) {
    els.btnSave.textContent = '暂无成绩';
    setTimeout(() => (els.btnSave.textContent = '保存成绩'), 1200);
    return;
  }
  await addHistory(makeEntry(sc));
  els.btnSave.textContent = '已保存';
  setTimeout(() => (els.btnSave.textContent = '保存成绩'), 1200);
}

async function renderHistory() {
  const got = await chrome.storage.local.get('bkHistory');
  const list = Array.isArray(got.bkHistory) ? got.bkHistory : [];
  els.historyList.innerHTML = '';
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'muted small-text';
    li.textContent = '暂无记录';
    els.historyList.appendChild(li);
    return;
  }
  for (const item of list) {
    const li = document.createElement('li');
    const t = document.createElement('span');
    t.className = 'h-title';
    t.textContent = item.title || '未命名';
    t.title = item.title || '';
    const sc = document.createElement('span');
    sc.className = 'h-score';
    sc.textContent = `${item.total} (${item.grade})`;
    sc.title = `覆盖 ${item.coverage}% · 稳定 ${item.stability}%${item.mode === 'ref' && item.accuracy !== undefined ? ` · 命中 ${item.accuracy}%` : ''}${item.mode === 'ref' ? ' · 参考模式' : ''}`;
    const d = document.createElement('span');
    d.className = 'h-date';
    const dt = new Date(item.ts || 0);
    d.textContent = `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
    li.appendChild(t);
    li.appendChild(sc);
    li.appendChild(d);
    els.historyList.appendChild(li);
  }
}

// ── 渲染 ──
function setScoreTexts(cov, stab, hit, total, grade) {
  els.scoreCov.textContent = cov;
  els.scoreStab.textContent = stab;
  if (els.scoreHit) els.scoreHit.textContent = hit;
  els.scoreTotal.textContent = total;
  els.scoreGrade.textContent = grade;
}

function render() {
  const db = lastUpdate.levelDb;
  els.levelDb.textContent = micOn ? `${db.toFixed(1)} dBFS` : '-- dBFS';
  els.levelFill.style.width = micOn ? `${dbToPercent(db)}%` : `0%`;
  els.peakText.textContent = micOn ? `峰值 ${lastUpdate.peakDb.toFixed(1)} dB` : '峰值 --';
  const p = lastUpdate.pitch;
  if (micOn && p && p.voiced && p.f0) {
    els.pitchText.textContent = `音高：${hzToNote(p.f0)}（${p.f0.toFixed(1)} Hz）`;
  } else {
    els.pitchText.textContent = '音高：—';
  }
  const scoringOn = els.scoreCheck.checked;
  const micActive = micOn || micPaused;
  const sc = micActive && scoringOn ? lastUpdate.score : null;
  const refMode = !!(sc && sc.mode === 'ref');
  if (sc && sc.hasScore) {
    setScoreTexts(
      `${Math.round(sc.coverage)}%`,
      `${Math.round(sc.stability)}%`,
      refMode ? `${Math.round(sc.accuracy)}%` : '—',
      `${Math.round(sc.total)}`,
      sc.grade
    );
  } else if (sc && sc.frames > 0) {
    setScoreTexts('统计中', '统计中', refMode ? '统计中' : '—', '—', '统计中');
  } else if (!scoringOn) {
    setScoreTexts('已关闭', '—', '—', '—', '—');
  } else {
    setScoreTexts('—', '—', '—', '—', '—');
  }
  updateRecTime();
  if (els.scoreDiag) {
    const raw = lastUpdate.score;
    let conn;
    if (!micOn) conn = '麦克风未开启';
    else if (refMode) conn = currentVideo.hasVideo ? (currentVideo.playing ? '视频播放中，正在按参考比对' : '视频已暂停，暂停期间不计分') : '参考模式需视频连接（当前未连接，不计分）';
    else if (currentVideo.hasVideo) conn = currentVideo.playing ? '视频播放中，正在统计' : '视频已暂停，暂停期间不统计';
    else conn = '未连接视频，开启麦克风期间持续统计';
    const frames = raw ? `${raw.frames} 帧（有声 ${raw.voicedFrames}）` : '0 帧';
    let extra = '';
    if (refMode && raw && raw.voicedFrames > 0) {
      const mc = Math.round(raw.meanCents || 0);
      extra = ` · 平均偏差 ${mc >= 0 ? '+' : ''}${mc} 音分`;
    }
    els.scoreDiag.textContent = `模式：${refMode ? '参考' : '无参考'} · 状态：${conn} · 采样：${frames}${extra}`;
  }
}

// ── 事件绑定 ──
els.btnMic.addEventListener('click', async () => {
  if (micOn) {
    await bgRequest('micStop');
    setMicMsg('麦克风已关闭');
  } else {
    setMicMsg('正在开启麦克风…（若浏览器弹出授权框请点「允许」）');
    const resp = await bgRequest('micStart');
    if (!resp || !resp.ok) setMicMsg(`麦克风打开失败：${(resp && resp.error) || '未知错误'}`);
  }
});

els.btnRefresh.addEventListener('click', async () => {
  await refreshDevices();
  setMicMsg('设备列表已刷新');
});

els.micMonitor.addEventListener('change', async () => {
  const on = els.micMonitor.checked;
  updateMonitorUi();
  await chrome.storage.local.set({ bkMicMonitor: on });
  await bgRequest('setOption', { name: 'bkMicMonitor', value: on });
  if (on) setMicMsg(micOn ? '已开启麦克风外放（可拖动滑块调节音量；外放音箱请调小避免啸叫）。' : '已开启麦克风外放，开启麦克风或点「我要唱歌」后即可听到自己的声音。');
  else setMicMsg('已关闭麦克风外放。');
});

els.micMonitorVol.addEventListener('input', () => {
  updateMonitorUi();
});

els.micMonitorVol.addEventListener('change', async () => {
  const vol = monitorVolume();
  updateMonitorUi();
  await chrome.storage.local.set({ bkMicMonitorVol: vol });
  await bgRequest('setOption', { name: 'bkMicMonitorVol', value: vol });
});

els.deviceSelect.addEventListener('change', async () => {
  const val = els.deviceSelect.value;
  await chrome.storage.local.set({ bkDeviceId: val });
  await bgRequest('setOption', { name: 'bkDeviceId', value: val });
  setMicMsg(micOn ? '已切换麦克风设备（后台重新采集）' : '已保存麦克风设备选择');
});

els.btnRec.addEventListener('click', async () => {
  const resp = await bgRequest('toggleRecord');
  if (!resp || !resp.ok) {
    els.recMsg.textContent = `录音操作失败：${(resp && resp.error) || '未知错误'}`;
    return;
  }
  if (resp.recording) els.recMsg.textContent = '录音中…（停止后保存到浏览器下载目录）';
  else if (resp.seconds !== undefined) els.recMsg.textContent = `已停止录音（${fmtTime(resp.seconds)}），正在保存到浏览器下载目录…`;
});

els.scoreCheck.addEventListener('change', async () => {
  const on = els.scoreCheck.checked;
  await chrome.storage.local.set({ bkScoreOn: on });
  await bgRequest('setOption', { name: 'bkScoreOn', value: on });
  render();
});

els.btnReset.addEventListener('click', async () => {
  await bgRequest('resetScore');
});

els.btnSave.addEventListener('click', saveScoreManual);

els.btnClearHistory.addEventListener('click', async () => {
  await chrome.storage.local.set({ bkHistory: [] });
  lastAutoSavedKey = '';
  renderHistory();
});

els.btnRefGen.addEventListener('click', async () => {
  if (!currentVideo.key || !currentVideo.url) {
    els.refGenMsg.textContent = '请先打开 B 站视频页并等待顶部显示「播放中/已暂停」。';
    return;
  }
  els.refGenMsg.textContent = '正在提交生成任务…';
  const res = await bgRequest('startKaraoke', { key: currentVideo.key, url: currentVideo.url, title: currentVideo.title || '' });
  if (!res || !res.ok) {
    els.refGenMsg.textContent = `生成失败：${(res && res.error) || '未知错误'}`;
    return;
  }
  if (res.ready) {
    els.refGenMsg.textContent = '该视频已有参考：已加载并启动麦克风，可在 B 站页面悬浮窗中跟唱。';
  } else {
    els.refGenMsg.textContent = '生成任务已提交，进度会显示在 B 站页面右下角（请保持本地参考助手窗口打开）。';
  }
});

els.btnRefImport.addEventListener('click', () => els.refFile.click());

els.refFile.addEventListener('change', async () => {
  const file = els.refFile.files && els.refFile.files[0];
  els.refFile.value = '';
  if (!file) return;
  if (!currentVideo.key) {
    els.refGenMsg.textContent = '导入失败：请先打开 B 站视频页并等待顶部显示「播放中/已暂停」，参考需要绑定到该视频。';
    return;
  }
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error('参考文件过大（>5MB）');
    const text = await file.text();
    const raw = JSON.parse(text);
    const ref = parseReference(raw);
    const key = currentVideo.key;
    const oldRec = await loadRefRecord(key);
    await saveRefRecord({
      key,
      title: currentVideo.title || ref.title || '',
      source: ref.source || '',
      filename: file.name,
      importedAt: Date.now(),
      ref,
      stemId: oldRec && oldRec.stemId ? oldRec.stemId : '',
    });
    await bgRequest('reloadRef', { key });
    els.refGenMsg.textContent = `已导入并绑定参考：${file.name}`;
  } catch (e) {
    els.refGenMsg.textContent = `导入失败：${(e && e.message) || e}`;
  }
});

els.btnRefClear.addEventListener('click', async () => {
  const key = (state && state.refMeta && state.refMeta.key) || currentVideo.key;
  if (!key) return;
  await bgRequest('clearRef', { key });
  els.refGenMsg.textContent = '已清除当前视频参考（切回无参考评分）。';
});

els.refThreshold.addEventListener('change', async () => {
  const cents = Number(els.refThreshold.value) || 100;
  await chrome.storage.local.set({ bkRefThreshold: cents });
  await bgRequest('setOption', { name: 'bkRefThreshold', value: cents });
  els.refGenMsg.textContent = `命中阈值已设为 ±${cents} 音分。`;
});

// ── 来自后台的消息 ──
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.to !== 'ui') return;
  if (msg.type === 'bkState') {
    applyState(msg.data);
  } else if (msg.type === 'bkProgress') {
    const p = msg.data || {};
    if (p.error) els.refGenMsg.textContent = `生成失败：${p.error}`;
    else if (p.done) els.refGenMsg.textContent = '参考生成完成，已绑定到当前视频，可在 B 站页面悬浮窗中跟唱。';
    else if (p.busy) els.refGenMsg.textContent = `正在生成参考… ${Math.round(Number(p.percent) || 0)}% · ${p.stage || ''}（${Math.round(Number(p.elapsed) || 0)}s）`;
  }
});

// ── 启动 ──
(async function init() {
  const got = await chrome.storage.local.get(['bkScoreOn', 'bkRefThreshold', 'bkMicMonitor', 'bkMicMonitorVol']);
  if (got.bkScoreOn === false) els.scoreCheck.checked = false;
  if (Number(got.bkRefThreshold) === 50) els.refThreshold.value = '50';
  els.micMonitor.checked = got.bkMicMonitor === true;
  const vol = Number(got.bkMicMonitorVol);
  els.micMonitorVol.value = String(Number.isFinite(vol) ? Math.max(0, Math.min(100, Math.round(vol))) : 50);
  updateMonitorUi();
  updateRefUi(null);
  await refreshDevices();
  await renderHistory();
  const resp = await bgRequest('getState');
  if (resp && resp.ok && resp.state) applyState(resp.state);
  await pollVideo();
  render();
  setInterval(() => {
    render();
  }, 120);
  setInterval(pollVideo, 500);
})();
