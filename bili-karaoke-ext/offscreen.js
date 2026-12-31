// 后台音频引擎（offscreen document）：麦克风采集、YIN/评分 Worker、参考生成与保存。
// 侧边栏关闭后仍持续运行；与 B 站页面（content.js）及侧边栏通过 background 消息总线通信。
import { parseReference, refVoicedRatio } from './shared/ref-score.js';
import { segmentNotes, noteRange } from './shared/ktv-scene.js';
import { loadRefRecord, saveRefRecord, deleteRefRecord } from './shared/ref-store.js';

const REF_HELPER_URL = 'http://127.0.0.1:8765';
const SR = 44100;

// ── 状态 ──
let settings = { deviceId: '', threshold: 100, scoringOn: true, monitor: false, monitorVol: 50 };

let audioCtx = null;
let stream = null;
let sourceNode = null;
let workletNode = null;
let muteGain = null;
let monitorComp = null;
let monitorStream = null;
let monitorSourceNode = null;
let monitorGateNode = null;
let silentSink = null;
let worker = null;
let micOn = false;
let micStarting = false;
let micPaused = false;
let micError = '';

let lastUpdate = { levelDb: -90, peakDb: -90, pitch: { f0: null, clarity: 0, voiced: false }, score: null, ref: null, mode: 'plain', frames: [] };
let frameQueue = [];

let recording = false;
let recPcm = [];
let recSamples = 0;

let activeRef = null;
let activeRefMeta = null; // { filename, title, source, key }
let activeKey = '';
let refVersion = 0;
let resetToken = 0;
let ktvNotes = [];
let ktvRange = { minMidi: 48, maxMidi: 72 };
let refLoadToken = 0;

let videoSync = { key: '', url: '', title: '', playing: false, currentTime: 0, wall: Date.now(), hasVideo: false, volume: 1, playbackRate: 1 };

let generating = false;
let lastProgress = null;

// 原声 / 伴奏 播放状态
let generatingStem = false;
let stemMode = 'original'; // 'original' | 'instrumental'
let currentStemId = '';
let stemAudio = null;
let stemUrl = '';
let stemIdLoaded = '';
let stemError = '';

// ── 与 background 的通信 ──
function sendBg(msg, cb) {
  try {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        if (cb) cb(null);
        return;
      }
      if (cb) cb(resp);
    });
  } catch (e) {
    if (cb) cb(null);
  }
}

function relay(kind, payload) {
  sendBg({ to: 'bg', type: 'relay', kind, payload });
}

function fetchJson(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 2500);
  return fetch(url, { ...(opts || {}), signal: ctrl.signal, cache: 'no-store' })
    .then((res) => res.json())
    .finally(() => clearTimeout(timer));
}

// ── 参考曲线管理 ──
function estimateVideoTime() {
  if (!videoSync.hasVideo || !videoSync.playing) return null;
  const base = Number(videoSync.currentTime) || 0;
  const wall = Number(videoSync.wall) || Date.now();
  const rate = Number(videoSync.playbackRate) > 0 ? Number(videoSync.playbackRate) : 1;
  return Math.max(0, base + ((Date.now() - wall) / 1000) * rate);
}

function resetWorkerForRef() {
  if (!worker) return;
  worker.postMessage({ type: 'threshold', cents: Number(settings.threshold) || 100 });
  worker.postMessage({ type: 'scoring', scoring: !!settings.scoringOn });
  worker.postMessage({ type: 'setRef', ref: activeRef || null });
}

function activateRef(ref, meta) {
  activeRef = ref || null;
  activeRefMeta = meta || null;
  activeKey = meta && meta.key ? meta.key : '';
  if (activeRef) {
    try {
      ktvNotes = segmentNotes(activeRef);
      ktvRange = noteRange(ktvNotes);
    } catch (e) {
      ktvNotes = [];
      ktvRange = { minMidi: 48, maxMidi: 72 };
    }
  } else {
    ktvNotes = [];
    ktvRange = { minMidi: 48, maxMidi: 72 };
  }
  refVersion += 1;
  resetToken += 1;
  frameQueue = [];
  resetWorkerForRef();
  emitState();
}

function deactivateRef() {
  if (!activeRef && !activeRefMeta) return;
  activeRef = null;
  activeRefMeta = null;
  activeKey = '';
  ktvNotes = [];
  ktvRange = { minMidi: 48, maxMidi: 72 };
  refVersion += 1;
  resetToken += 1;
  frameQueue = [];
  resetWorkerForRef();
  emitState();
}

async function loadRefForKey(key) {
  const token = ++refLoadToken;
  if (!key) {
    currentStemId = '';
    if (activeRef) deactivateRef();
    return;
  }
  const rec = await loadRefRecord(key);
  if (token !== refLoadToken) return;
  if (key !== videoSync.key) return;
  currentStemId = rec && rec.stemId ? rec.stemId : '';
  if (rec && rec.ref) {
    if (activeRef && activeRefMeta && activeRefMeta.key === key) {
      emitState();
      return;
    }
    let parsed = null;
    try {
      parsed = parseReference(rec.ref);
    } catch (e) {}
    if (parsed) {
      parsed.title = rec.title || parsed.title;
      parsed.source = rec.source || parsed.source;
      activateRef(parsed, { filename: rec.filename || '', title: rec.title || parsed.title, source: rec.source || '', key });
      return;
    }
  }
  if (activeRef) deactivateRef();
  else emitState();
}

function buildTrackConfig() {
  const start = activeRef ? activeRef.startMs || 0 : 0;
  return {
    version: refVersion,
    threshold: Number(settings.threshold) || 100,
    resetToken,
    ref: activeRef
      ? {
          notes: ktvNotes.map((n) => ({
            s: n.startMs / 1000,
            e: n.endMs / 1000,
            f0: n.f0,
            midi: n.midi,
            i0: Math.max(0, Math.round((n.startMs - start) / activeRef.hopMs)),
            i1: Math.min(activeRef.f0.length - 1, Math.round((n.endMs - start) / activeRef.hopMs)),
          })),
          range: ktvRange,
        }
      : null,
  };
}

function buildState() {
  const frames = frameQueue.splice(0, 400);
  const mode = lastUpdate.mode || (activeRef ? 'ref' : 'plain');
  let score = lastUpdate.score || null;
  if (score) {
    score = {
      ...score,
      mode,
      total: Math.round(Number(score.total) || 0),
      accuracy: score.accuracy === null || score.accuracy === undefined ? score.accuracy : Math.round(Number(score.accuracy) || 0),
      coverage: Math.round(Number(score.coverage) || 0),
      stability: Math.round(Number(score.stability) || 0),
      meanCents: Math.round(Number(score.meanCents) || 0),
    };
  }
  return {
    micOn,
    micStarting,
    micError,
    levelDb: lastUpdate.levelDb,
    peakDb: lastUpdate.peakDb,
    pitch: lastUpdate.pitch || { f0: null, clarity: 0, voiced: false },
    f0: micOn && lastUpdate.pitch && lastUpdate.pitch.voiced && lastUpdate.pitch.f0 ? Math.round(lastUpdate.pitch.f0 * 10) / 10 : 0,
    score,
    mode,
    ref: lastUpdate.ref || null,
    scoringOn: !!settings.scoringOn,
    threshold: Number(settings.threshold) || 100,
    refVersion,
    resetToken,
    refActive: !!activeRef,
    refKey: activeRef ? activeRefMeta && activeRefMeta.key : '',
    refMeta: activeRef && activeRefMeta
      ? {
          filename: activeRefMeta.filename || '',
          title: activeRefMeta.title || activeRef.title || '',
          key: activeRefMeta.key || '',
          duration: activeRef.duration || 0,
          voicedRatio: refVoicedRatio(activeRef),
        }
      : null,
    videoKey: videoSync.key,
    title: videoSync.title,
    frames,
    recording,
    recSeconds: recording ? recSamples / SR : 0,
    micPaused,
    playbackMode: stemMode,
    stemAvailable: !!currentStemId,
    stemBusy: generatingStem,
  };
}

let emitScheduled = false;
function emitState() {
  if (emitScheduled) return;
  emitScheduled = true;
  setTimeout(() => {
    emitScheduled = false;
    relay('bkState', buildState());
  }, 20);
}

setInterval(() => {
  if (micOn || micStarting || activeRef || recording || generating || generatingStem || stemMode === 'instrumental') emitState();
}, 100);

// ── 麦克风与 Worker ──
function friendlyMicError(err) {
  if (!err) return '未知错误';
  if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
    return '权限被拒绝：请在浏览器弹窗允许本扩展使用麦克风（或先在扩展侧边栏点一次「开启麦克风」授权）';
  }
  if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
    return '没有检测到麦克风设备，请检查麦克风是否插好并在系统里启用';
  }
  if (err.name === 'NotReadableError') {
    return '麦克风被其他程序占用（会议/录音软件），请关闭后重试';
  }
  return err.message || err.name || String(err);
}

function onWorkerMessage(ev) {
  const m = ev.data;
  if (!m || m.type !== 'update') return;
  lastUpdate = m;
  if (Array.isArray(m.frames) && m.frames.length) {
    for (const f of m.frames) frameQueue.push([f.i, f.f0 > 0 ? 1 : 0, f.hit ? 1 : 0]);
    if (frameQueue.length > 3000) frameQueue.splice(0, frameQueue.length - 2000);
  }
  emitState();
}

function cleanupAudio() {
  try {
    if (workletNode) workletNode.port.onmessage = null;
  } catch (e) {}
  try {
    if (sourceNode) sourceNode.disconnect();
  } catch (e) {}
  try {
    if (workletNode) workletNode.disconnect();
  } catch (e) {}
  try {
    if (muteGain) muteGain.disconnect();
  } catch (e) {}
  try {
    if (monitorComp) monitorComp.disconnect();
  } catch (e) {}
  try {
    if (monitorGateNode) monitorGateNode.disconnect();
  } catch (e) {}
  try {
    if (monitorSourceNode) monitorSourceNode.disconnect();
  } catch (e) {}
  try {
    if (silentSink) silentSink.disconnect();
  } catch (e) {}
  monitorComp = null;
  monitorGateNode = null;
  monitorSourceNode = null;
  silentSink = null;
  if (monitorStream) {
    try {
      monitorStream.getTracks().forEach((t) => t.stop());
    } catch (e) {}
  }
  monitorStream = null;
  if (stream) {
    try {
      stream.getTracks().forEach((t) => t.stop());
    } catch (e) {}
  }
  stream = null;
  workletNode = null;
  sourceNode = null;
  muteGain = null;
  if (worker) {
    try {
      worker.terminate();
    } catch (e) {}
    worker = null;
  }
  if (audioCtx) {
    try {
      audioCtx.close().catch(() => {});
    } catch (e) {}
    audioCtx = null;
  }
  lastUpdate = { levelDb: -90, peakDb: -90, pitch: { f0: null, clarity: 0, voiced: false }, score: null, ref: null, mode: activeRef ? 'ref' : 'plain', frames: [] };
  micPaused = false;
}

async function acquireMainStream(deviceId) {
  const baseAudio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  const audio = deviceId ? { ...baseAudio, deviceId: { exact: deviceId } } : baseAudio;
  try {
    return await navigator.mediaDevices.getUserMedia({ audio, video: false });
  } catch (err) {
    if (deviceId && err && err.name === 'OverconstrainedError') {
      const s = await navigator.mediaDevices.getUserMedia({ audio: baseAudio, video: false });
      sendBg({ to: 'bg', type: 'setOption', name: 'bkDeviceId', value: '' });
      return s;
    }
    throw err;
  }
}

async function acquireMonitorStream(mainStream, deviceId) {
  try {
    let actualDev = '';
    try {
      const tr = mainStream.getAudioTracks()[0];
      actualDev = (tr && tr.getSettings && tr.getSettings().deviceId) || deviceId || '';
    } catch (e) {}
    const monAudio = { echoCancellation: false, noiseSuppression: true, autoGainControl: false };
    const monConstraints = actualDev ? { ...monAudio, deviceId: { exact: actualDev } } : monAudio;
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: monConstraints, video: false });
    } catch (e1) {
      return await navigator.mediaDevices.getUserMedia({ audio: monAudio, video: false });
    }
  } catch (e) {
    return null;
  }
}

// 视频暂停时关闭麦克风但保留评分引擎（worker/音高/评分状态不丢），继续播放时再接回采集
function releaseCaptureKeepEngine() {
  try {
    if (sourceNode) sourceNode.disconnect();
  } catch (e) {}
  try {
    if (monitorSourceNode) monitorSourceNode.disconnect();
  } catch (e) {}
  sourceNode = null;
  monitorSourceNode = null;
  if (stream) {
    try {
      stream.getTracks().forEach((t) => t.stop());
    } catch (e) {}
  }
  if (monitorStream) {
    try {
      monitorStream.getTracks().forEach((t) => t.stop());
    } catch (e) {}
  }
  stream = null;
  monitorStream = null;
  if (audioCtx) {
    try {
      audioCtx.suspend().catch(() => {});
    } catch (e) {}
  }
}

function micPause() {
  if (!micOn) return { ok: true, micOn: false };
  if (recording) stopRecording();
  releaseCaptureKeepEngine();
  micOn = false;
  micStarting = false;
  micPaused = true;
  micError = '';
  emitState();
  return { ok: true, micOn: false, micPaused: true };
}

async function micResume() {
  if (micOn) return { ok: true, micOn: true };
  if (!worker || !audioCtx || !workletNode || !monitorGateNode) {
    micPaused = false;
    return await startMic();
  }
  try {
    stream = await acquireMainStream(settings.deviceId);
    monitorStream = await acquireMonitorStream(stream, settings.deviceId);
    sourceNode = audioCtx.createMediaStreamSource(stream);
    sourceNode.connect(workletNode);
    let monInput = sourceNode;
    if (monitorStream) {
      monitorSourceNode = audioCtx.createMediaStreamSource(monitorStream);
      monInput = monitorSourceNode;
    }
    monInput.connect(monitorGateNode);
    try {
      await audioCtx.resume();
    } catch (e) {}
    muteGain.gain.value = monitorGainValue();
    applyMonitorGain();
    micOn = true;
    micPaused = false;
    micError = '';
    emitState();
    return { ok: true, micOn: true };
  } catch (err) {
    micOn = false;
    micPaused = false;
    micError = friendlyMicError(err);
    cleanupAudio();
    emitState();
    return { ok: false, error: micError };
  }
}

async function startMic(overrideDeviceId) {
  if (micOn) return { ok: true, micOn: true };
  if (micStarting) return { ok: true, micStarting: true };
  if (worker || audioCtx) cleanupAudio();
  micPaused = false;
  micStarting = true;
  micError = '';
  emitState();
  try {
    const deviceId = overrideDeviceId !== undefined ? overrideDeviceId : settings.deviceId;
    const baseAudio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const audio = deviceId ? { ...baseAudio, deviceId: { exact: deviceId } } : baseAudio;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    } catch (err) {
      if (deviceId && err && err.name === 'OverconstrainedError') {
        stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudio, video: false });
        sendBg({ to: 'bg', type: 'setOption', name: 'bkDeviceId', value: '' });
      } else {
        throw err;
      }
    }
    audioCtx = new AudioContext({ sampleRate: SR });
    await audioCtx.audioWorklet.addModule('audio-worklet.js');
    worker = new Worker('worker.js', { type: 'module' });
    worker.onmessage = onWorkerMessage;
    worker.onerror = (e) => {
      micError = `分析 Worker 出错：${(e && e.message) || '未知错误'}`;
      emitState();
    };
    worker.postMessage({ type: 'init', sr: audioCtx.sampleRate });
    worker.postMessage({ type: 'scoring', scoring: !!settings.scoringOn });
    worker.postMessage({ type: 'threshold', cents: Number(settings.threshold) || 100 });
    if (activeRef) worker.postMessage({ type: 'setRef', ref: activeRef });
    worker.postMessage({ type: 'playing', playing: !!videoSync.playing });

    sourceNode = audioCtx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(audioCtx, 'mic-tap', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    workletNode.port.onmessage = (ev) => onBlock(ev.data);

    // 分析支路：原始采样 → mic-tap → 静音增益 → destination（只为拉动 worklet，不发声）
    silentSink = audioCtx.createGain();
    silentSink.gain.value = 0;
    sourceNode.connect(workletNode);
    workletNode.connect(silentSink);
    silentSink.connect(audioCtx.destination);

    // 外放监听支路：优先单独申请「浏览器降噪 + 回声消除」的流；失败则退回原始流
    let monInput = sourceNode;
    try {
      let actualDev = '';
      try {
        const tr = stream.getAudioTracks()[0];
        actualDev = (tr && tr.getSettings && tr.getSettings().deviceId) || deviceId || '';
      } catch (e) {}
      const monAudio = { echoCancellation: false, noiseSuppression: true, autoGainControl: false };
      const monConstraints = actualDev ? { ...monAudio, deviceId: { exact: actualDev } } : monAudio;
      try {
        monitorStream = await navigator.mediaDevices.getUserMedia({ audio: monConstraints, video: false });
      } catch (e1) {
        monitorStream = await navigator.mediaDevices.getUserMedia({ audio: monAudio, video: false });
      }
      if (monitorStream) {
        monitorSourceNode = audioCtx.createMediaStreamSource(monitorStream);
        monInput = monitorSourceNode;
      }
    } catch (e2) {
      monitorStream = null;
      monitorSourceNode = null;
      monInput = sourceNode;
    }
    monitorGateNode = new AudioWorkletNode(audioCtx, 'monitor-gate', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    muteGain = audioCtx.createGain();
    muteGain.gain.value = monitorGainValue(); // 默认静音；开启「外放麦克风声音」后按音量外放
    monitorComp = audioCtx.createDynamicsCompressor();
    monitorComp.threshold.value = -18;
    monitorComp.knee.value = 20;
    monitorComp.ratio.value = 3;
    monitorComp.attack.value = 0.01;
    monitorComp.release.value = 0.25;
    monInput.connect(monitorGateNode);
    monitorGateNode.connect(muteGain);
    muteGain.connect(monitorComp);
    monitorComp.connect(audioCtx.destination);
    if (audioCtx.state === 'suspended') {
      try {
        await audioCtx.resume();
      } catch (e) {}
    }
    applyMonitorGain();
    micOn = true;
    micStarting = false;
    emitState();
    return { ok: true, micOn: true };
  } catch (err) {
    micStarting = false;
    micError = friendlyMicError(err);
    cleanupAudio();
    emitState();
    return { ok: false, error: micError };
  }
}

function stopMic() {
  if (recording) stopRecording();
  cleanupAudio();
  micOn = false;
  micStarting = false;
  micPaused = false;
  micError = '';
  emitState();
  return { ok: true };
}

function monitorGainValue() {
  const raw = Number(settings.monitorVol);
  const vol = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 50;
  // 麦克风透传后原始电平已足够：滑块 0–100% 对应 0–1 倍增益（默认 50%），避免过响与放大底噪
  return settings.monitor ? vol / 100 : 0;
}

function applyMonitorGain() {
  if (!muteGain || !audioCtx) return;
  const g = monitorGainValue();
  try {
    muteGain.gain.setTargetAtTime(g, audioCtx.currentTime, 0.02);
  } catch (e) {
    try {
      muteGain.gain.value = g;
    } catch (e2) {}
  }
}

function onBlock(block) {
  if (!(block instanceof Float32Array) || !block.length) return;
  if (recording) {
    const pcm = new Int16Array(block.length);
    for (let i = 0; i < block.length; i++) {
      const s = block[i];
      pcm[i] = s >= 1 ? 32767 : s <= -1 ? -32768 : Math.round(s * 32767);
    }
    recPcm.push(pcm);
    recSamples += pcm.length;
  }
  const vt = estimateVideoTime();
  if (worker) worker.postMessage({ type: 'block', samples: block, vt }, [block.buffer]);
}

// ── 录音 ──
function sanitize(text) {
  return (
    String(text || '')
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || '未命名'
  );
}

function tsString(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function buildWavFromPcm(chunks, totalSamples) {
  const buf = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SR, true);
  view.setUint32(28, SR * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);
  const bytes = new Uint8Array(buf, 44);
  let pos = 0;
  for (const c of chunks) {
    bytes.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), pos);
    pos += c.byteLength;
  }
  return buf;
}

function bytesToBase64(u8) {
  let out = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    out += String.fromCharCode.apply(null, u8.subarray(i, Math.min(u8.length, i + step)));
  }
  return btoa(out);
}

function startRecording() {
  if (!micOn || recording) return { ok: false, error: '麦克风未开启' };
  recPcm = [];
  recSamples = 0;
  recording = true;
  emitState();
  return { ok: true, recording: true };
}

function stopRecording() {
  if (!recording) return { ok: false };
  recording = false;
  const chunks = recPcm;
  const total = recSamples;
  recPcm = [];
  recSamples = 0;
  emitState();
  if (!total) return { ok: false, error: '未录到数据' };
  const wav = buildWavFromPcm(chunks, total);
  const u8 = new Uint8Array(wav);
  const base = sanitize(videoSync.title || 'B站视频');
  const filename = `BiliKaraoke/${base}_${tsString(new Date())}.wav`;
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const CHUNK = 192 * 1024;
  const totalChunks = Math.ceil(u8.length / CHUNK);
  for (let seq = 0; seq < totalChunks; seq++) {
    const part = u8.subarray(seq * CHUNK, Math.min(u8.length, (seq + 1) * CHUNK));
    relay('bkSaveWavChunk', { id, seq, total: totalChunks, filename, data: bytesToBase64(part) });
  }
  return { ok: true, seconds: total / SR };
}

// ── 参考生成（本地参考助手） ──
async function generateRef({ key, url, title }) {
  if (generating) return { ok: true, generating: true };
  if (!url || !key) return { ok: false, error: '缺少视频链接' };
  generating = true;
  lastProgress = { busy: true, percent: 2, stage: '连接本地参考助手…', elapsed: 0 };
  relay('bkProgress', lastProgress);
  let tick = null;
  let ok = false;
  let errorMsg = '';
  try {
    const health = await fetchJson(`${REF_HELPER_URL}/health`, null, 2500);
    if (!health || !health.ok) throw new Error('HELPER_DOWN');
    lastProgress = { busy: true, percent: 4, stage: '已连接，准备下载音频…', elapsed: 0 };
    relay('bkProgress', lastProgress);
    tick = setInterval(async () => {
      try {
        const h = await fetchJson(`${REF_HELPER_URL}/health`, null, 2000);
        if (h && h.ok && h.busy) {
          const pct = Math.max(lastProgress.percent || 0, Math.min(99, Math.round(h.percent || 0)));
          lastProgress = { busy: true, percent: pct, stage: h.stage || '生成中…', elapsed: h.elapsed || 0 };
          relay('bkProgress', lastProgress);
        }
      } catch (e) {}
    }, 500);
    const out = await fetchJson(
      `${REF_HELPER_URL}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: url, title: title || '' }),
      },
      600000
    );
    if (!out || !out.ok || !out.ref) throw new Error((out && out.error) || '参考助手返回异常');
    const ref = parseReference(out.ref);
    const fileName = `${sanitize(ref.title || title || 'reference')}.bkref.json`;
    let stemId = out.stemId || '';
    if (!stemId) {
      const oldRec = await loadRefRecord(key);
      if (oldRec && oldRec.stemId) stemId = oldRec.stemId;
    }
    await saveRefRecord({
      key,
      title: ref.title || title || '',
      source: ref.source || '',
      filename: fileName,
      importedAt: Date.now(),
      ref,
      stemId,
    });
    if (!videoSync.key || videoSync.key === key) {
      videoSync.key = videoSync.key || key;
      currentStemId = stemId;
      activateRef(ref, { filename: fileName, key, title: ref.title || title || '', source: ref.source || '' });
    }
    ok = true;
    lastProgress = { busy: false, percent: 100, stage: '参考准备完成', elapsed: out.elapsed || 0, done: true };
    relay('bkProgress', lastProgress);
    await startMic();
    relay('bkRefReady', { key });
  } catch (e) {
    errorMsg = (e && e.message) || String(e);
    if (errorMsg === 'HELPER_DOWN') {
      errorMsg = '未检测到本地参考助手：请在电脑上双击 ref-builder 文件夹里的 start_ref_helper.bat（保持黑色窗口打开），然后重试。';
    } else if (errorMsg === 'Failed to fetch' || errorMsg === 'AbortError' || /NetworkError/i.test(errorMsg)) {
      errorMsg = '无法连接本地参考助手：请确认已双击 ref-builder\\start_ref_helper.bat 并保持窗口打开。';
    }
    lastProgress = { busy: false, percent: 0, stage: '生成失败', error: errorMsg };
    relay('bkProgress', lastProgress);
  } finally {
    if (tick) clearInterval(tick);
    generating = false;
  }
  return ok ? { ok: true } : { ok: false, error: errorMsg };
}

// ── 原唱 / 伴奏 切换（伴奏由本地助手从同一视频分离并缓存为 m4a） ──
function stopStemPlayback() {
  if (stemAudio) {
    try {
      stemAudio.pause();
    } catch (e) {}
  }
}

function unloadStem() {
  stopStemPlayback();
  if (stemAudio) {
    try {
      stemAudio.removeAttribute('src');
      stemAudio.load();
    } catch (e) {}
  }
  if (stemUrl) {
    try {
      URL.revokeObjectURL(stemUrl);
    } catch (e) {}
  }
  stemAudio = null;
  stemUrl = '';
  stemIdLoaded = '';
}

async function ensureStemLoaded(id) {
  if (stemAudio && stemIdLoaded === id) return true;
  unloadStem();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let resp;
    try {
      resp = await fetch(`${REF_HELPER_URL}/stem/${id}`, { signal: ctrl.signal, cache: 'no-store' });
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) throw new Error(`伴奏音轨下载失败（HTTP ${resp.status}）`);
    const blob = await resp.blob();
    if (blob.size < 500) throw new Error('伴奏音轨为空');
    stemUrl = URL.createObjectURL(blob);
    stemAudio = new Audio(stemUrl);
    stemAudio.preload = 'auto';
    stemIdLoaded = id;
    stemError = '';
    return true;
  } catch (e) {
    stemError = (e && e.message) || String(e);
    unloadStem();
    return false;
  }
}

function syncStemNow() {
  if (!stemAudio || stemMode !== 'instrumental') return;
  try {
    const v = Number(videoSync.volume);
    stemAudio.volume = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 1));
  } catch (e) {}
  try {
    const rate = Number(videoSync.playbackRate);
    stemAudio.playbackRate = Math.max(0.5, Math.min(2.5, Number.isFinite(rate) && rate > 0 ? rate : 1));
  } catch (e) {}
  if (videoSync.hasVideo && videoSync.playing) {
    const expected = estimateVideoTime();
    if (expected === null) return;
    if (stemAudio.readyState >= 1 && Math.abs(stemAudio.currentTime - expected) > 0.12) {
      try {
        stemAudio.currentTime = Math.max(0, expected);
      } catch (e) {}
    }
    if (stemAudio.paused) {
      try {
        stemAudio.currentTime = Math.max(0, expected);
      } catch (e) {}
      const p = stemAudio.play();
      if (p && p.catch) p.catch(() => {});
    }
  } else if (!stemAudio.paused) {
    stemAudio.pause();
  }
}

async function setPlaybackMode(m) {
  const mode = m && m.mode === 'instrumental' ? 'instrumental' : 'original';
  if (m && m.key && m.key !== videoSync.key) {
    videoSync.key = m.key;
    videoSync.url = m.url || videoSync.url;
    videoSync.title = m.title || videoSync.title;
    videoSync.hasVideo = true;
  }
  const mv = Number(m && m.volume);
  if (Number.isFinite(mv)) videoSync.volume = Math.max(0, Math.min(1, mv));
  if (mode === 'original') {
    stopStemPlayback();
    stemMode = 'original';
    emitState();
    return { ok: true, mode: 'original' };
  }
  const key = videoSync.key;
  if (!key) return { ok: false, error: '当前页面未检测到视频' };
  if (!activeRef || !activeRefMeta || activeRefMeta.key !== key) {
    await loadRefForKey(key);
  }
  if (!currentStemId) {
    const rec = await loadRefRecord(key);
    currentStemId = rec && rec.stemId ? rec.stemId : '';
  }
  if (!currentStemId) {
    stemMode = 'original';
    emitState();
    return { ok: false, needStem: true, error: '该视频暂无伴奏缓存，请先生成伴奏' };
  }
  const loaded = await ensureStemLoaded(currentStemId);
  if (!loaded) {
    stemMode = 'original';
    emitState();
    return { ok: false, error: stemError || '伴奏加载失败' };
  }
  stemMode = 'instrumental';
  syncStemNow();
  emitState();
  return { ok: true, mode: 'instrumental' };
}

async function generateStem({ key, url, title }) {
  if (generatingStem) return { ok: false, error: '正在生成伴奏中，请稍候' };
  if (!url || !key) return { ok: false, error: '缺少视频链接' };
  generatingStem = true;
  lastProgress = { busy: true, percent: 2, stage: '连接本地参考助手…', elapsed: 0 };
  relay('bkProgress', { ...lastProgress, title: '正在生成伴奏…' });
  let tick = null;
  let ok = false;
  let errorMsg = '';
  let stemId = '';
  try {
    const health = await fetchJson(`${REF_HELPER_URL}/health`, null, 2500);
    if (!health || !health.ok) throw new Error('HELPER_DOWN');
    lastProgress = { busy: true, percent: 4, stage: '已连接，准备下载音频…', elapsed: 0 };
    relay('bkProgress', { ...lastProgress, title: '正在生成伴奏…' });
    tick = setInterval(async () => {
      try {
        const h = await fetchJson(`${REF_HELPER_URL}/health`, null, 2000);
        if (h && h.ok && h.busy) {
          const pct = Math.max(lastProgress.percent || 0, Math.min(99, Math.round(h.percent || 0)));
          lastProgress = { busy: true, percent: pct, stage: h.stage || '生成中…', elapsed: h.elapsed || 0 };
          relay('bkProgress', { ...lastProgress, title: '正在生成伴奏…' });
        }
      } catch (e) {}
    }, 500);
    const out = await fetchJson(
      `${REF_HELPER_URL}/separate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: url, title: title || '' }),
      },
      300000
    );
    if (!out || !out.ok || !out.stemId) throw new Error((out && out.error) || '伴奏生成失败');
    stemId = out.stemId;
    const rec = await loadRefRecord(key);
    if (rec) {
      rec.stemId = stemId;
      await saveRefRecord(rec);
    } else {
      await saveRefRecord({ key, title: title || '', source: url, stemId, stemOnly: true, importedAt: Date.now() });
    }
    if (!videoSync.key || videoSync.key === key) currentStemId = stemId;
    ok = true;
    relay('bkProgress', { busy: false, percent: 100, stage: '伴奏生成完成', elapsed: out.elapsed || 0, done: true, title: '正在生成伴奏…' });
  } catch (e) {
    errorMsg = (e && e.message) || String(e);
    if (errorMsg === 'HELPER_DOWN') {
      errorMsg = '未检测到本地参考助手：请在电脑上双击 ref-builder 文件夹里的 start_ref_helper.bat（保持窗口打开），然后重试。';
    } else if (errorMsg === 'Failed to fetch' || errorMsg === 'AbortError' || /NetworkError/i.test(errorMsg)) {
      errorMsg = '无法连接本地参考助手：请确认已双击 ref-builder\\start_ref_helper.bat 并保持窗口打开。';
    }
    relay('bkProgress', { busy: false, percent: 0, stage: '伴奏生成失败', error: errorMsg, title: '正在生成伴奏…' });
  } finally {
    if (tick) clearInterval(tick);
    generatingStem = false;
    emitState();
  }
  return ok ? { ok: true, stemId } : { ok: false, error: errorMsg };
}

async function startKaraoke(payload) {
  const key = payload.key || videoSync.key;
  const url = payload.url || videoSync.url;
  const title = payload.title || videoSync.title;
  if (!key || !url) return { ok: false, error: '当前页面未检测到视频' };
  videoSync.key = key;
  videoSync.url = url;
  videoSync.title = title;
  videoSync.hasVideo = true;
  await loadRefForKey(key);
  if (activeRef && activeRefMeta && activeRefMeta.key === key) {
    await startMic();
    relay('bkRefReady', { key, existing: true });
    return { ok: true, ready: true };
  }
  generateRef({ key, url, title });
  return { ok: true, ready: false, generating: true };
}

// ── 视频同步 ──
function applyVideoSync(d) {
  if (!d) return;
  const prevKey = videoSync.key;
  const vol = Number(d.volume);
  const rate = Number(d.playbackRate);
  videoSync = {
    key: d.key || '',
    url: d.url || '',
    title: d.title || '',
    playing: !!d.playing,
    currentTime: Number(d.currentTime) || 0,
    wall: Number(d.wall) || Date.now(),
    hasVideo: !!d.hasVideo,
    volume: Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : 1,
    playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
  };
  if (worker) worker.postMessage({ type: 'playing', playing: videoSync.playing });
  if (videoSync.key !== prevKey) {
    if (stemMode === 'instrumental' || stemAudio) {
      unloadStem();
      stemMode = 'original';
      emitState();
    }
    loadRefForKey(videoSync.key);
  }
  syncStemNow();
}

// ── 消息处理 ──
const handlers = {
  getState: () => ({ ok: true, state: buildState() }),
  getTrackConfig: () => ({ ok: true, config: buildTrackConfig() }),
  updateVideo: (m) => {
    applyVideoSync(m.video || m);
    return { ok: true };
  },
  startKaraoke: (m) => startKaraoke(m),
  generateRef: (m) => generateRef(m),
  generateStem: (m) => generateStem(m),
  setPlaybackMode: (m) => setPlaybackMode(m),
  micStart: (m) => startMic(m && m.deviceId !== undefined ? m.deviceId : undefined),
  micPause: () => micPause(),
  micResume: () => micResume(),
  micStop: () => stopMic(),
  restartMic: async () => {
    const was = micOn;
    stopMic();
    emitState();
    if (was) return startMic();
    return { ok: true };
  },
  reloadRef: async (m) => {
    const key = (m && m.key) || videoSync.key;
    if (activeRefMeta && activeRefMeta.key === key) {
      activeRef = null;
      activeRefMeta = null;
    }
    unloadStem();
    stemMode = 'original';
    await loadRefForKey(key);
    return { ok: true };
  },
  clearRef: async (m) => {
    const key = (m && m.key) || videoSync.key || activeKey;
    if (key) await deleteRefRecord(key);
    unloadStem();
    stemMode = 'original';
    if (!videoSync.key || videoSync.key === key) currentStemId = '';
    if (activeRefMeta && activeRefMeta.key === key) deactivateRef();
    else emitState();
    return { ok: true };
  },
  resetScore: () => {
    if (worker) worker.postMessage({ type: 'resetScore' });
    resetToken += 1;
    frameQueue = [];
    emitState();
    return { ok: true };
  },
  toggleRecord: () => (recording ? stopRecording() : startRecording()),
  pageLeave: (m) => {
    const key = (m && m.key) || videoSync.key;
    if (!key || key === videoSync.key || !videoSync.key) {
      unloadStem();
      stemMode = 'original';
      if (micOn || micStarting || recording || micPaused || worker || audioCtx) {
        stopMic();
      } else {
        emitState();
      }
      micPaused = false;
      videoSync = { key: '', url: '', title: '', playing: false, currentTime: 0, wall: Date.now(), hasVideo: false, volume: 1, playbackRate: 1 };
      if (worker) worker.postMessage({ type: 'playing', playing: false });
      currentStemId = '';
      if (activeRef) {
        activeRef = null;
        activeRefMeta = null;
        activeKey = '';
        ktvNotes = [];
        ktvRange = { minMidi: 48, maxMidi: 72 };
        refVersion += 1;
        resetToken += 1;
        frameQueue = [];
        resetWorkerForRef();
      }
      emitState();
    }
    return { ok: true };
  },
  applySettings: (m) => {
    const s = m.settings || {};
    const prevDevice = settings.deviceId;
    settings = {
      deviceId: s.deviceId || '',
      threshold: Number(s.threshold) || 100,
      scoringOn: s.scoringOn !== false,
      monitor: s.monitor === true,
      monitorVol: Number.isFinite(Number(s.monitorVol)) ? Math.max(0, Math.min(100, Math.round(Number(s.monitorVol)))) : 50,
    };
    if (worker) {
      worker.postMessage({ type: 'threshold', cents: settings.threshold });
      worker.postMessage({ type: 'scoring', scoring: settings.scoringOn });
    }
    applyMonitorGain();
    if (micOn && prevDevice !== settings.deviceId) {
      stopMic();
      startMic();
    }
    emitState();
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.to !== 'offscreen') return;
  const fn = handlers[msg.type];
  if (!fn) {
    sendResponse({ ok: false, error: 'unknown action' });
    return;
  }
  try {
    const r = fn(msg);
    if (r && typeof r.then === 'function') {
      r.then((v) => sendResponse(v)).catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    sendResponse(r);
  } catch (e) {
    sendResponse({ ok: false, error: String(e) });
  }
});

// 启动时向 background 拉取设置，并广播一次状态
sendBg({ to: 'bg', type: 'getSettings' }, (resp) => {
  if (resp && resp.ok && resp.settings) {
    const st = resp.settings;
    settings = {
      deviceId: st.deviceId || '',
      threshold: Number(st.threshold) || 100,
      scoringOn: st.scoringOn !== false,
      monitor: st.monitor === true,
      monitorVol: Number.isFinite(Number(st.monitorVol)) ? Math.max(0, Math.min(100, Math.round(Number(st.monitorVol)))) : 50,
    };
  }
  emitState();
});
