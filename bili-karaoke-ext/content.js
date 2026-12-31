// Content Script（B 站页面）：
// 1) 回答侧边栏/背景对播放器状态的查询；
// 2) 注入悬浮「我要唱歌」按钮：点击 → 后台生成参考并显示进度条 → 完成后弹出可拖动/缩放/折叠的跟唱悬浮窗；
// 3) 把播放器状态（是否播放、currentTime）同步给后台音频引擎，接收麦克风/评分状态并渲染跟唱轨道；
// 4) 接收录音 WAV 分片并在页面触发下载；原生全屏时显示轻量 HUD。
// 音频采集与算法在后台 offscreen 文档中运行，关闭侧边栏不会中断。
(() => {
  if (window.__biliKaraokeLoaded) return;
  window.__biliKaraokeLoaded = true;

  // ───────────────────────── 播放器状态 ─────────────────────────
  function getVideo() {
    const selectors = ['#bilibili-player video', '.bpx-player-video-wrap video', '.bpx-player-container video', '#bilibili-player-wrap video'];
    for (const sel of selectors) {
      const v = document.querySelector(sel);
      if (v && v.getBoundingClientRect().width > 160) return v;
    }
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const style = window.getComputedStyle(v);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const area = r.width * r.height;
      if (r.width > 160 && r.height > 90 && area > bestArea) {
        best = v;
        bestArea = area;
      }
    }
    return best;
  }

  function getTitle() {
    const h1 = document.querySelector('h1.video-title, h1[class*="video-title"], .media-title, .video-title');
    let t = h1 ? h1.textContent : document.title;
    t = (t || '').replace(/\s+/g, ' ').replace(/_哔哩哔哩.*$/, '').trim();
    return t || 'B站视频';
  }

  function pageKey() {
    let p = '1';
    try {
      p = new URLSearchParams(location.search).get('p') || '1';
    } catch (e) {}
    return `${location.pathname}?p=${p}`;
  }

  function getState() {
    const v = getVideo();
    if (!v) return { hasVideo: false };
    return {
      hasVideo: true,
      playing: !v.paused && !v.ended,
      duration: Number.isFinite(v.duration) ? v.duration : 0,
      currentTime: v.currentTime || 0,
      now: Date.now(),
      videoKey: pageKey(),
      title: getTitle(),
    };
  }

  // ───────────────────────── 与 background 通信 ─────────────────────────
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

  function bgFire(msg) {
    try {
      chrome.runtime.sendMessage({ to: 'bg', ...msg }, () => void chrome.runtime.lastError);
    } catch (e) {}
  }

  // ───────────────────────── 小工具 ─────────────────────────
  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function midiToNote(midi) {
    const m = Math.round(midi);
    const idx = ((m % 12) + 12) % 12;
    return NOTE_NAMES[idx] + (Math.floor(m / 12) - 1);
  }

  function hzToMidi(f0) {
    return 69 + 12 * Math.log2(f0 / 440.0);
  }

  function foldCents(cents) {
    let c = cents % 1200;
    if (c >= 600) c -= 1200;
    if (c < -600) c += 1200;
    return c;
  }

  function foldMidi(micMidi, refMidi) {
    if (!Number.isFinite(micMidi)) return null;
    if (refMidi === null || refMidi === undefined || !Number.isFinite(refMidi)) return micMidi;
    return micMidi + 12 * Math.round((refMidi - micMidi) / 12);
  }

  function judge(playerF0, refF0, threshold) {
    if (!(playerF0 > 0) || !(refF0 > 0)) return null;
    const cents = foldCents(1200 * Math.log2(playerF0 / refF0));
    return { cents, hit: Math.abs(cents) <= threshold };
  }

  function dbToPercent(db) {
    const d = Number.isFinite(db) ? db : -90;
    return Math.max(0, Math.min(100, Math.round(((d + 60) / 60) * 100)));
  }

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  // ───────────────────────── 顶部轻量 HUD（全屏 / 悬浮窗不可见时兜底） ─────────────────────────
  const HUD_STYLE = `
    :host { all: initial; }
    .hud {
      position: fixed; left: 16px; bottom: 84px; z-index: 2147483000;
      min-width: 220px; max-width: 340px; box-sizing: border-box;
      padding: 8px 12px; border-radius: 10px;
      background: rgba(15, 17, 23, 0.82); color: #eef0f6;
      border: 1px solid rgba(230, 184, 0, 0.55);
      font: 12px/1.5 "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
      pointer-events: none; user-select: none;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .top { gap: 8px; }
    .badge {
      flex: 0 0 auto; padding: 0 6px; border-radius: 4px; font-size: 11px;
      background: #e6b800; color: #14161c; font-weight: 700;
    }
    .note { flex: 1; color: #ffd94d; font-weight: 700; font-size: 13px; white-space: nowrap; }
    .rec { flex: 0 0 auto; color: #ff6b6b; font-weight: 700; display: none; }
    .meter { height: 6px; margin: 6px 0 4px; border-radius: 3px; background: #2c3049; overflow: hidden; }
    .fill { height: 100%; width: 0%; border-radius: 3px; background: linear-gradient(90deg, #4da3ff, #ffd94d, #ff6b6b); }
    .meta { color: #c9cede; font-size: 11px; }
    .score { color: #ffffff; font-weight: 700; }
    .ref-row { display: none; }
    .ref { color: #ffd94d; font-weight: 700; }
    .diff.hit { color: #5be49b; font-weight: 700; }
    .diff.miss { color: #ff8a8a; font-weight: 700; }
    .diff.neutral { color: #c9cede; }
  `;

  let hudHost = null;
  let hudRefs = null;

  function buildHud() {
    hudHost = document.createElement('div');
    hudHost.id = 'bk-hud-host';
    const root = hudHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = HUD_STYLE;
    root.appendChild(style);
    const wrap = document.createElement('div');
    wrap.className = 'hud';
    wrap.innerHTML = `
      <div class="row top">
        <span class="badge">跟唱</span>
        <span class="note">—</span>
        <span class="rec">● 录音</span>
      </div>
      <div class="meter"><div class="fill"></div></div>
      <div class="row meta">
        <span class="db">-90 dB</span>
        <span class="score">未开始评分</span>
      </div>
      <div class="row meta ref-row">
        <span class="ref">参考 —</span>
        <span class="diff neutral"></span>
      </div>`;
    root.appendChild(wrap);
    hudRefs = {
      wrap,
      note: wrap.querySelector('.note'),
      rec: wrap.querySelector('.rec'),
      fill: wrap.querySelector('.fill'),
      db: wrap.querySelector('.db'),
      score: wrap.querySelector('.score'),
      refRow: wrap.querySelector('.ref-row'),
      ref: wrap.querySelector('.ref'),
      diff: wrap.querySelector('.diff'),
    };
    hudHost.style.cssText = 'display:none;';
  }

  function ensureHudAttached() {
    if (!hudHost) return;
    const fs = document.fullscreenElement;
    const parent = fs || document.body;
    if (hudHost.parentElement !== parent) parent.appendChild(hudHost);
    hudRefs.wrap.style.bottom = fs ? '24px' : '84px';
  }

  function renderHud(data) {
    if (!hudHost) buildHud();
    const wantShow = !!(data && data.micOn && karaokeActive && (document.fullscreenElement || !trackPanelUsable()));
    if (!wantShow) {
      hudHost.style.display = 'none';
      return;
    }
    ensureHudAttached();
    hudHost.style.display = 'block';
    hudRefs.note.textContent = data.noteText || '—';
    hudRefs.fill.style.width = `${Math.max(0, Math.min(100, Number(data.levelPct) || 0))}%`;
    hudRefs.db.textContent = `${Number(data.levelDb || -90).toFixed(0)} dB`;
    hudRefs.rec.style.display = data.recording ? 'inline' : 'none';
    if (data.recording && data.recText) hudRefs.rec.textContent = `● 录音 ${data.recText}`;
    const prefix = data.playing ? '' : '暂停 · ';
    hudRefs.score.textContent = prefix + (data.scoreText || '未开始评分');
    if (data.refText) {
      hudRefs.refRow.style.display = 'flex';
      hudRefs.ref.textContent = data.refText;
      hudRefs.diff.textContent = data.refDiff || '';
      hudRefs.diff.className = `diff ${data.refHit === true ? 'hit' : data.refHit === false ? 'miss' : 'neutral'}`;
    } else {
      hudRefs.refRow.style.display = 'none';
    }
  }

  // ───────────────────────── 页面内悬浮菜单栏（我要唱歌 / 原声伴奏 / 轨道 / 重计分 / 录音 / 设置）与进度卡片 ─────────────────────────
  let singHost = null;
  let singBtn = null;
  let singLbl = null;
  let menuEls = null;
  let singBusy = false;
  let preparingStart = false;
  let finishArmed = false;
  let micPausedByVideo = false;
  let startToken = 0;
  let resultHost = null;
  let resultEls = null;
  let resultTimer = null;
  let resultTick = null;
  let playbackMode = 'original';
  let stemAvailable = false;
  let stemBusy = false;
  let volumes = { original: 0.1, instrumental: 0.1 };
  let savedVideoMuted = false;
  let mutedByUs = false;
  let lastSyncVideoKey = '';
  let progressHost = null;
  let progressEls = null;
  let progressData = null;
  let menuDragBound = false;
  let menuSide = 'right';
  let menuTopPct = 65;
  let menuExpanded = false;
  let menuCollapseTimer = null;
  let menuDragging = false;
  let resultResumeOnClose = false;

  function applyMenuDock() {
    if (!singHost) return;
    singHost.style.position = 'fixed';
    singHost.style.top = `${menuTopPct}%`;
    singHost.style.bottom = 'auto';
    singHost.style.transform = 'translateY(-50%)';
    if (menuSide === 'left') {
      singHost.style.left = '10px';
      singHost.style.right = 'auto';
    } else {
      singHost.style.right = '10px';
      singHost.style.left = 'auto';
    }
  }

  function setMenuExpanded(expanded) {
    menuExpanded = !!expanded;
    if (menuCollapseTimer) {
      clearTimeout(menuCollapseTimer);
      menuCollapseTimer = null;
    }
    if (menuEls && menuEls.dock) menuEls.dock.classList.toggle('collapsed', !menuExpanded);
  }

  function scheduleMenuCollapse() {
    if (menuCollapseTimer) clearTimeout(menuCollapseTimer);
    menuCollapseTimer = setTimeout(() => {
      menuCollapseTimer = null;
      if (!menuExpanded) return;
      if (singHost && singHost.matches(':hover')) return;
      if (menuDragging) return;
      setMenuExpanded(false);
    }, 900);
  }

  function buildMenuBar() {
    singHost = document.createElement('div');
    singHost.id = 'bk-menu-host';
    singHost.style.cssText = 'position:fixed;right:10px;top:65%;transform:translateY(-50%);z-index:2147482000;';
    const root = singHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .dock {
        padding: 7px; border-radius: 18px;
        background: rgba(15, 17, 23, 0.9); color: #eef0f6;
        border: 1px solid rgba(230, 184, 0, 0.42);
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.06);
        backdrop-filter: blur(12px);
        font: 12px/1.3 "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
        user-select: none; transition: opacity 0.18s ease, transform 0.18s ease;
      }
      .dock.collapsed { padding: 0; background: transparent; border: none; box-shadow: none; backdrop-filter: none; }
      .tab {
        display: none; width: 46px; height: 46px; border-radius: 50%;
        align-items: center; justify-content: center; font-size: 20px; line-height: 1;
        background: linear-gradient(135deg, #ffe07a, #d9a300); color: #14161c;
        border: 1px solid rgba(255, 255, 255, 0.5); cursor: pointer;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4), 0 0 0 3px rgba(230, 184, 0, 0.16);
        opacity: 0.88; transition: transform 0.15s ease, opacity 0.15s ease;
      }
      .tab:hover { opacity: 1; transform: scale(1.06); }
      .dock.collapsed .tab { display: flex; }
      .dock.collapsed .panel { display: none; }
      .panel { width: 172px; display: flex; flex-direction: column; gap: 6px; }
      .head { display: flex; align-items: center; gap: 6px; padding: 0 2px 2px; }
      .grip { cursor: move; color: #9aa1b8; padding: 1px 3px; touch-action: none; font-size: 13px; }
      .grip:hover { color: #ffd94d; }
      .brand { flex: 1; color: #ffd94d; font-weight: 800; font-size: 12px; letter-spacing: 1px; }
      .fold {
        width: 22px; height: 20px; padding: 0; border-radius: 6px;
        border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(255, 255, 255, 0.05);
        color: #c9cede; cursor: pointer; font-size: 12px; line-height: 1; font-family: inherit;
      }
      .fold:hover { border-color: #e6b800; color: #ffd94d; }
      .b {
        height: 30px; padding: 0 10px; border-radius: 10px;
        border: 1px solid rgba(255, 255, 255, 0.08); background: rgba(255, 255, 255, 0.055);
        color: #eef0f6; font: 600 12px "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
        cursor: pointer; white-space: nowrap; font-family: inherit;
        transition: background 0.15s ease, border-color 0.15s ease, transform 0.05s ease;
      }
      .b:hover { background: rgba(255, 217, 77, 0.12); border-color: rgba(230, 184, 0, 0.6); }
      .b:active { transform: scale(0.97); }
      .b.active { background: rgba(230, 184, 0, 0.22); border-color: #e6b800; color: #ffd94d; }
      .b.primary {
        height: 36px; border: none; border-radius: 12px;
        background: linear-gradient(135deg, #ffe27a, #d9a300); color: #14161c;
        font-weight: 800; font-size: 13px; box-shadow: 0 4px 12px rgba(230, 184, 0, 0.3);
      }
      .b.primary:hover { filter: brightness(1.05); }
      .b:disabled { opacity: 0.55; cursor: wait; }
      .seg { display: flex; }
      .seg .b { flex: 1; border-radius: 0; }
      .seg .b:first-child { border-radius: 10px 0 0 10px; }
      .seg .b:last-child { border-radius: 0 10px 10px 0; }
      .volWrap { display: flex; align-items: center; gap: 6px; padding: 0 2px; height: 26px; }
      .volIco { font-size: 12px; color: #ffd94d; }
      .vol { flex: 1; min-width: 0; accent-color: #e6b800; cursor: pointer; }
      .volPct { width: 34px; text-align: right; color: #c9cede; font-size: 11px; }
      .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
      .grid .b { width: 100%; padding: 0 4px; }
    `;
    root.appendChild(style);
    const dock = document.createElement('div');
    dock.className = 'dock collapsed';
    dock.innerHTML = `
      <button class="tab" type="button" title="展开跟唱菜单">🎤</button>
      <div class="panel">
        <div class="head">
          <span class="grip" title="按住拖动，松手自动靠边">⠿</span>
          <span class="brand">跟唱助手</span>
          <button class="fold" type="button" title="收起">—</button>
        </div>
        <button class="b primary sing" type="button"><span class="lbl">🎤 我要唱歌</span></button>
        <span class="seg">
          <button class="b orig" type="button" title="播放视频自带原声">原声</button>
          <button class="b inst" type="button" title="静音视频并播放本地分离出的伴奏">伴奏</button>
        </span>
        <span class="volWrap" title="调节当前模式（原声/伴奏）的播放音量，两种模式分别记忆">
          <span class="volIco">🔊</span>
          <input class="vol" type="range" min="0" max="100" step="5" value="10">
          <span class="volPct">10%</span>
        </span>
        <div class="grid">
          <button class="b track" type="button" title="显示/隐藏跟唱轨道悬浮窗">轨道</button>
          <button class="b reset" type="button" title="重新开始计分">重计分</button>
          <button class="b rec" type="button" title="开始/停止录音">录音</button>
          <button class="b settings" type="button" title="打开侧边栏设置面板">设置</button>
        </div>
      </div>`;
    root.appendChild(dock);
    menuEls = {
      dock,
      tab: dock.querySelector('.tab'),
      fold: dock.querySelector('.fold'),
      grip: dock.querySelector('.grip'),
      sing: dock.querySelector('.sing'),
      singLbl: dock.querySelector('.lbl'),
      orig: dock.querySelector('.orig'),
      inst: dock.querySelector('.inst'),
      vol: dock.querySelector('.vol'),
      volPct: dock.querySelector('.volPct'),
      track: dock.querySelector('.track'),
      reset: dock.querySelector('.reset'),
      rec: dock.querySelector('.rec'),
      settings: dock.querySelector('.settings'),
    };
    singBtn = menuEls.sing;
    singLbl = menuEls.singLbl;
    menuEls.sing.addEventListener('click', () => startKaraokeFlow());
    menuEls.orig.addEventListener('click', () => switchPlayback('original'));
    menuEls.inst.addEventListener('click', () => switchPlayback('instrumental'));
    menuEls.vol.addEventListener('input', () => {
      onVolumeInput();
    });
    menuEls.vol.addEventListener('change', () => {
      onVolumeCommit();
    });
    menuEls.track.addEventListener('click', () => toggleTrackWindow());
    menuEls.reset.addEventListener('click', () => {
      bgRequest('resetScore');
    });
    menuEls.rec.addEventListener('click', async () => {
      karaokeActive = true;
      ensureVideoSyncNow();
      const r = await bgRequest('toggleRecord');
      if (r && !r.ok) showProgressError(`录音：${r.error || '操作失败'}`);
    });
    menuEls.settings.addEventListener('click', () => {
      bgRequest('openSettings');
    });
    menuEls.tab.addEventListener('click', (e) => {
      e.stopPropagation();
      setMenuExpanded(true);
    });
    menuEls.fold.addEventListener('click', (e) => {
      e.stopPropagation();
      setMenuExpanded(false);
    });
    singHost.addEventListener('pointerenter', () => {
      if (menuDragBound && !menuDragging) setMenuExpanded(true);
    });
    singHost.addEventListener('pointerleave', () => {
      scheduleMenuCollapse();
    });
    initMenuDrag();
    loadMenuPos();
    loadVolumes();
    applyMenuDock();
    updateMenuUi();
  }

  function clampVol(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0.1;
  }

  function currentVolume() {
    return playbackMode === 'instrumental' ? volumes.instrumental : volumes.original;
  }

  function updateVolumeUi() {
    if (!menuEls || !menuEls.vol) return;
    const pct = Math.round(currentVolume() * 100);
    if (Number(menuEls.vol.value) !== pct) menuEls.vol.value = String(pct);
    if (menuEls.volPct) menuEls.volPct.textContent = `${pct}%`;
  }

  function onVolumeInput() {
    if (!menuEls || !menuEls.vol) return;
    const v = clampVol(Number(menuEls.vol.value) / 100);
    if (playbackMode === 'instrumental') volumes.instrumental = v;
    else volumes.original = v;
    if (menuEls.volPct) menuEls.volPct.textContent = `${Math.round(v * 100)}%`;
    const video = getVideo();
    if (video && playbackMode === 'original') {
      try {
        video.muted = false;
        savedVideoMuted = false;
        video.volume = v;
      } catch (e) {}
    }
    karaokeActive = true;
    ensureVideoSyncNow();
  }

  function onVolumeCommit() {
    try {
      chrome.storage.local.set({
        bkMenuVolumes: { original: clampVol(volumes.original), instrumental: clampVol(volumes.instrumental) },
      });
    } catch (e) {}
  }

  function loadVolumes() {
    try {
      chrome.storage.local.get('bkMenuVolumes', (got) => {
        if (chrome.runtime.lastError) return;
        const sv = got && got.bkMenuVolumes;
        if (sv) {
          volumes.original = clampVol(sv.original);
          volumes.instrumental = clampVol(sv.instrumental);
        } else {
          volumes = { original: 0.1, instrumental: 0.1 };
        }
        const video = getVideo();
        if (video && playbackMode === 'original') {
          try {
            video.volume = volumes.original;
          } catch (e) {}
        }
        updateVolumeUi();
      });
    } catch (e) {}
  }

  function initMenuDrag() {
    if (menuDragBound || !menuEls) return;
    menuDragBound = true;
    const grip = menuEls.grip;
    let dragging = false;
    let sx = 0;
    let sy = 0;
    let sl = 0;
    let st = 0;
    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      const rect = singHost.getBoundingClientRect();
      dragging = true;
      menuDragging = true;
      sx = e.clientX;
      sy = e.clientY;
      sl = rect.left;
      st = rect.top;
      singHost.style.transform = 'none';
      try {
        grip.setPointerCapture(e.pointerId);
      } catch (err) {}
      e.preventDefault();
      e.stopPropagation();
    };
    const onMove = (e) => {
      if (!dragging) return;
      const w = singHost.offsetWidth || 180;
      const h = singHost.offsetHeight || 200;
      let left = sl + (e.clientX - sx);
      let top = st + (e.clientY - sy);
      left = Math.max(0, Math.min(window.innerWidth - w, left));
      top = Math.max(0, Math.min(window.innerHeight - h, top));
      singHost.style.left = `${left}px`;
      singHost.style.top = `${top}px`;
      singHost.style.right = 'auto';
      singHost.style.bottom = 'auto';
      e.preventDefault();
    };
    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      menuDragging = false;
      try {
        grip.releasePointerCapture(e.pointerId);
      } catch (err) {}
      const rect = singHost.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      menuSide = cx < window.innerWidth / 2 ? 'left' : 'right';
      menuTopPct = Math.max(8, Math.min(92, (cy / window.innerHeight) * 100));
      applyMenuDock();
      try {
        chrome.storage.local.set({ bkMenuDock: { side: menuSide, topPct: Math.round(menuTopPct * 10) / 10 } });
      } catch (err) {}
      setMenuExpanded(false);
    };
    grip.addEventListener('pointerdown', onDown);
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  }

  function loadMenuPos() {
    try {
      chrome.storage.local.get('bkMenuDock', (got) => {
        if (chrome.runtime.lastError) return;
        const d = got && got.bkMenuDock;
        if (d) {
          if (d.side === 'left' || d.side === 'right') menuSide = d.side;
          if (Number.isFinite(d.topPct)) menuTopPct = Math.max(8, Math.min(92, d.topPct));
        }
        applyMenuDock();
        updateMenuUi();
      });
    } catch (e) {}
  }

  function ensureSingButton() {
    if (!singHost) buildMenuBar();
    if (singHost.parentElement !== document.body) {
      try {
        document.body.appendChild(singHost);
      } catch (e) {}
    }
  }

  function updateMenuUi() {
    if (!menuEls) return;
    if (singLbl) singLbl.textContent = singBusy ? '生成中…' : '🎤 我要唱歌';
    menuEls.sing.disabled = !!singBusy;
    menuEls.orig.classList.toggle('active', playbackMode === 'original');
    menuEls.inst.classList.toggle('active', playbackMode === 'instrumental');
    menuEls.inst.textContent = stemBusy ? '伴奏生成中…' : '伴奏';
    menuEls.inst.disabled = !!stemBusy;
    const trackShown = !!(trackHost && trackHost.isConnected && trackHost.style.display !== 'none');
    menuEls.track.classList.toggle('active', trackShown);
    menuEls.rec.classList.toggle('active', !!live.recording);
    menuEls.rec.textContent = live.recording ? '停止录音' : '录音';
    updateVolumeUi();
  }

  function setSingBusy(busy) {
    singBusy = !!busy;
    updateMenuUi();
  }

  function buildProgressCard() {
    progressHost = document.createElement('div');
    progressHost.id = 'bk-progress-host';
    progressHost.style.cssText = 'position:fixed;right:16px;bottom:74px;width:340px;max-width:calc(100vw - 24px);z-index:2147482001;display:none;';
    const root = progressHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .card {
        background: rgba(15, 17, 23, 0.97); color: #eef0f6;
        border: 1px solid rgba(230, 184, 0, 0.6); border-radius: 12px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45); padding: 10px 12px;
        font: 12px/1.5 "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
      }
      .title { display: flex; justify-content: space-between; align-items: baseline; color: #ffd94d; font-weight: 700; font-size: 13px; margin-bottom: 6px; }
      .pct { font-size: 12px; }
      .bar { height: 10px; border-radius: 5px; background: #2c3049; overflow: hidden; }
      .fill { height: 100%; width: 0%; border-radius: 5px; background: linear-gradient(90deg, #4da3ff, #ffd94d, #ff6b6b); transition: width 0.25s ease; }
      .row { display: flex; justify-content: space-between; gap: 8px; margin-top: 5px; color: #c9cede; font-size: 11px; }
      .stage { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .err { color: #ff9b9b; font-size: 12px; margin-top: 6px; white-space: pre-wrap; word-break: break-word; display: none; }
      .btns { display: none; gap: 8px; margin-top: 8px; justify-content: flex-end; }
      button {
        background: #252a3f; color: #eef0f6; border: 1px solid #3d4364; border-radius: 6px;
        padding: 3px 10px; font-size: 12px; cursor: pointer; font-family: inherit;
      }
      button:hover { border-color: #e6b800; }
      button.primary { background: #3a3220; border-color: #e6b800; color: #ffd94d; font-weight: 700; }
    `;
    root.appendChild(style);
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="title"><span class="ptitle">正在准备参考…</span><span class="pct">0%</span></div>
      <div class="bar"><div class="fill"></div></div>
      <div class="row"><span class="stage">连接本地参考助手…</span><span class="elapsed">0s</span></div>
      <div class="err"></div>
      <div class="btns"><button class="retry primary" type="button">重试</button><button class="close" type="button">关闭</button></div>`;
    root.appendChild(card);
    progressEls = {
      card,
      title: card.querySelector('.ptitle'),
      pct: card.querySelector('.pct'),
      fill: card.querySelector('.fill'),
      stage: card.querySelector('.stage'),
      elapsed: card.querySelector('.elapsed'),
      row: card.querySelector('.row'),
      err: card.querySelector('.err'),
      btns: card.querySelector('.btns'),
      retry: card.querySelector('.retry'),
      close: card.querySelector('.close'),
    };
    progressEls.retry.addEventListener('click', () => {
      hideProgress();
      startKaraokeFlow();
    });
    progressEls.close.addEventListener('click', () => {
      hideProgress();
      setSingBusy(false);
    });
  }

  function ensureProgressHost() {
    if (!progressHost) buildProgressCard();
    if (progressHost.parentElement !== document.body) {
      try {
        document.body.appendChild(progressHost);
      } catch (e) {}
    }
  }

  function showProgress(p) {
    ensureProgressHost();
    progressData = p || {};
    const pct = Math.max(0, Math.min(100, Math.round(Number(progressData.percent) || 0)));
    progressHost.style.display = 'block';
    progressEls.card.classList.remove('error');
    progressEls.title.textContent = progressData.title || '正在生成参考…';
    progressEls.pct.textContent = `${pct}%`;
    progressEls.pct.style.display = '';
    progressEls.fill.style.width = `${pct}%`;
    progressEls.row.style.display = 'flex';
    progressEls.stage.textContent = progressData.stage || '生成中…';
    progressEls.elapsed.textContent = `${Math.round(Number(progressData.elapsed) || 0)}s`;
    progressEls.err.style.display = 'none';
    progressEls.btns.style.display = 'none';
  }

  function showProgressError(message) {
    ensureProgressHost();
    progressHost.style.display = 'block';
    progressEls.card.classList.add('error');
    progressEls.title.textContent = '参考生成失败';
    progressEls.pct.textContent = '';
    progressEls.pct.style.display = 'none';
    progressEls.fill.style.width = '0%';
    progressEls.row.style.display = 'none';
    progressEls.err.textContent = message || '生成失败';
    progressEls.err.style.display = 'block';
    progressEls.btns.style.display = 'flex';
    setSingBusy(false);
  }

  function hideProgress() {
    progressData = null;
    if (progressHost) progressHost.style.display = 'none';
  }

  // ───────────────────────── 演唱结束结果窗（倒计时 3 秒） ─────────────────────────
  function buildResultCard() {
    resultHost = document.createElement('div');
    resultHost.id = 'bk-result-host';
    resultHost.style.cssText = 'position:fixed;left:50%;top:46%;transform:translate(-50%,-50%);z-index:2147483002;display:none;';
    const root = resultHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .card {
        width: 300px; max-width: calc(100vw - 32px); box-sizing: border-box;
        padding: 18px 20px 14px; text-align: center; cursor: pointer;
        background: rgba(15, 17, 23, 0.97); color: #eef0f6;
        border: 1px solid rgba(255, 217, 77, 0.85); border-radius: 16px;
        box-shadow: 0 14px 44px rgba(0, 0, 0, 0.55), 0 0 26px rgba(255, 217, 77, 0.28);
        font: 13px/1.5 "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
        user-select: none;
      }
      .title { color: #ffd94d; font-size: 15px; font-weight: 800; letter-spacing: 1px; margin-bottom: 8px; }
      .main { display: flex; align-items: baseline; justify-content: center; gap: 16px; margin: 4px 0 8px; }
      .grade { font-size: 58px; font-weight: 900; color: #ffd94d; line-height: 1; text-shadow: 0 0 20px rgba(255, 217, 77, 0.65); }
      .total { font-size: 40px; font-weight: 800; color: #fff; line-height: 1; }
      .total small { display: block; font-size: 12px; color: #9aa1b8; font-weight: 400; margin-top: 2px; }
      .rows { display: flex; justify-content: center; gap: 14px; color: #c9cede; font-size: 12px; margin-bottom: 10px; }
      .rows b { color: #eef0f6; }
      .none { color: #c9cede; margin: 14px 0 10px; }
      .count { color: #ffd94d; font-weight: 700; font-size: 12px; }
      .bar { height: 4px; border-radius: 2px; background: #2c3049; overflow: hidden; margin-top: 8px; }
      .fill { height: 100%; width: 100%; background: linear-gradient(90deg, #ffd94d, #ff6b6b); }
    `;
    root.appendChild(style);
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `
      <div class="title">🎉 演唱结束</div>
      <div class="main"><div class="grade">—</div><div class="total">—<small>总分</small></div></div>
      <div class="rows"><span>命中率 <b class="acc">—</b></span><span>覆盖 <b class="cov">—</b></span><span>稳定 <b class="stab">—</b></span></div>
      <div class="none" style="display:none">本次未获得有效分数（未检测到有效演唱或评分已关闭）</div>
      <div class="count">3 秒后自动关闭</div>
      <div class="bar"><div class="fill"></div></div>`;
    root.appendChild(card);
    resultEls = {
      card,
      grade: card.querySelector('.grade'),
      total: card.querySelector('.total'),
      acc: card.querySelector('.acc'),
      cov: card.querySelector('.cov'),
      stab: card.querySelector('.stab'),
      rows: card.querySelector('.rows'),
      none: card.querySelector('.none'),
      count: card.querySelector('.count'),
      fill: card.querySelector('.fill'),
    };
    card.addEventListener('click', () => hideResultWindow());
  }

  function hideResultWindow(allowResume = true) {
    if (resultTimer) {
      clearTimeout(resultTimer);
      resultTimer = null;
    }
    if (resultTick) {
      clearInterval(resultTick);
      resultTick = null;
    }
    if (resultHost) resultHost.style.display = 'none';
    const shouldResume = allowResume && resultResumeOnClose;
    resultResumeOnClose = false;
    if (shouldResume) {
      const v = getVideo();
      if (v) {
        try {
          const p = v.play();
          if (p && p.catch) p.catch(() => {});
        } catch (e) {}
      }
    }
  }

  function showResultWindow(data, resumeOnClose) {
    resultResumeOnClose = false;
    hideResultWindow(false);
    if (!resultHost) buildResultCard();
    if (resultHost.parentElement !== document.body) {
      try {
        document.body.appendChild(resultHost);
      } catch (e) {}
    }
    const d = data || { hasScore: false };
    if (d.hasScore) {
      resultEls.grade.textContent = d.grade || '—';
      resultEls.total.innerHTML = `${d.total}<small>总分</small>`;
      resultEls.acc.textContent = d.accuracy === null || d.accuracy === undefined ? '—' : `${d.accuracy}%`;
      resultEls.cov.textContent = `${d.coverage}%`;
      resultEls.stab.textContent = `${d.stability}%`;
      resultEls.rows.style.display = 'flex';
      resultEls.none.style.display = 'none';
    } else {
      resultEls.grade.textContent = '—';
      resultEls.total.innerHTML = '—<small>总分</small>';
      resultEls.rows.style.display = 'none';
      resultEls.none.style.display = 'block';
    }
    resultHost.style.display = 'block';
    let remain = 3;
    resultEls.count.textContent = `${remain} 秒后自动关闭`;
    resultEls.fill.style.transition = 'none';
    resultEls.fill.style.width = '100%';
    void resultEls.fill.offsetWidth;
    resultEls.fill.style.transition = 'width 3s linear';
    resultEls.fill.style.width = '0%';
    resultResumeOnClose = !!resumeOnClose;
    resultTick = setInterval(() => {
      remain -= 1;
      if (remain > 0) resultEls.count.textContent = `${remain} 秒后自动关闭`;
    }, 1000);
    resultTimer = setTimeout(() => {
      hideResultWindow();
    }, 3000);
  }

  // ───────────────────────── 悬浮跟唱窗（不改动网页布局） ─────────────────────────
  const PANEL_STYLE = `
    :host { all: initial; }
    .float {
      position: relative; width: 100%; height: 100%;
      box-sizing: border-box; display: flex; flex-direction: column;
      background: rgba(15, 17, 23, 0.96); color: #eef0f6;
      border: 1px solid rgba(230, 184, 0, 0.55); border-radius: 12px;
      box-shadow: 0 10px 32px rgba(0, 0, 0, 0.45);
      font: 12px/1.4 "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
      overflow: hidden; user-select: none;
    }
    .bar {
      flex: 0 0 auto;
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 5px 10px; cursor: move;
      background: linear-gradient(90deg, rgba(230, 184, 0, 0.22), rgba(230, 184, 0, 0.04));
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      color: #ffd94d; font-size: 12px; font-weight: 700;
    }
    .bar .title { display: flex; align-items: center; gap: 6px; white-space: nowrap; overflow: hidden; }
    .bar .grip { font-weight: 400; font-size: 11px; color: #c9cede; opacity: 0.8; }
    .countdown {
      flex: 0 0 auto; padding: 2px 10px; border-radius: 999px; white-space: nowrap;
      background: #ffd94d; border: 1px solid #fff2b0;
      color: #14161c; font-weight: 800; font-size: 12px;
      box-shadow: 0 0 12px rgba(255, 217, 77, 0.75);
      animation: cdBadgePulse 1s ease-in-out infinite;
    }
    @keyframes cdBadgePulse {
      0%, 100% { transform: scale(1); box-shadow: 0 0 8px rgba(255, 217, 77, 0.55); }
      50% { transform: scale(1.1); box-shadow: 0 0 18px rgba(255, 217, 77, 0.95); }
    }
    .float.counting {
      box-shadow: 0 0 0 2px rgba(255, 217, 77, 0.75), 0 10px 32px rgba(0, 0, 0, 0.45);
    }
    .bar button {
      flex: 0 0 auto; background: #252a3f; color: #eef0f6; border: 1px solid #3d4364;
      border-radius: 6px; padding: 1px 8px; font-size: 12px; cursor: pointer; font-family: inherit;
    }
    .bar button:hover { border-color: #e6b800; }
    .bar .right { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
    .modes { display: inline-flex; gap: 3px; }
    .modes button { padding: 1px 7px; font-size: 11px; background: #1b1e2b; border-color: #3d4364; color: #c9cede; }
    .modes button.active { background: #3a3220; border-color: #e6b800; color: #ffd94d; font-weight: 700; }
    .float.fun .srow { display: none; }
    .float.fun .scoreBox { justify-content: center; align-items: center; gap: 2px; }
    .float.fun .grade { font-size: 34px; }
    .float.fun .total { font-size: 30px; }
    .float.fun .gradeRow { justify-content: center; gap: 10px; margin-bottom: 0; }
    .float.fun .mode { margin-top: 4px; justify-content: center; gap: 6px; }
    .body { flex: 1; min-height: 0; display: flex; gap: 10px; box-sizing: border-box; padding: 8px 10px 9px; overflow: hidden; }
    .left { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .trackWrap { flex: 1; min-height: 0; position: relative; background: #12141d; border-radius: 6px; overflow: hidden; }
    canvas { display: block; width: 100%; height: 100%; }
    .readout {
      flex: 0 0 auto; margin-top: 4px; font-size: 11px; color: #9aa1b8;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .scoreBox {
      position: relative;
      flex: 0 0 150px; display: flex; flex-direction: column; gap: 1px;
      border-left: 1px solid rgba(255, 255, 255, 0.08); padding-left: 10px; min-width: 0;
      overflow: hidden;
    }
    .gradeRow { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 2px; }
    .grade { font-size: 26px; font-weight: 800; color: #ffd94d; line-height: 1.1; }
    .total { font-size: 22px; font-weight: 800; color: #ffd94d; line-height: 1.1; }
    .srow { display: flex; justify-content: space-between; color: #9aa1b8; font-size: 11px; }
    .srow b { color: #eef0f6; font-weight: 700; }
    .mode {
      margin-top: auto; display: flex; justify-content: space-between; gap: 6px;
      font-size: 11px; color: #9aa1b8; white-space: nowrap; overflow: hidden;
    }
    .mode .tag { color: #ffd94d; }
    .resize {
      position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; z-index: 5;
      cursor: nwse-resize; touch-action: none;
      background: linear-gradient(135deg, transparent 0 45%, rgba(255, 217, 77, 0.55) 45% 55%, transparent 55% 70%, rgba(255, 217, 77, 0.75) 70% 80%, transparent 80%);
    }
  `;

  let trackHost = null;
  let trackEls = null;
  let trackCtx = null;

  let trackCfgVersion = -1;
  let trackThreshold = 100;
  let trackResetToken = -1;
  let trackRef = null; // { notes: [{s,e,f0,midi,i0,i1}], range:{minMidi,maxMidi} }
  let live = { micOn: false, f0: 0, score: null, scoringOn: true, micError: '', recording: false, recSeconds: 0, levelDb: -90, pitch: null };
  let results = new Map();
  let micHistory = [];
  let cfgRequestAt = 0;
  let trackLoopRunning = false;
  let lastTrackTime = null;
  let floatMinimized = false;
  let floatDragBound = false;
  let floatResizeBound = false;
  let trackMode = 'fun';
  let floatW = 600;
  let floatH = 170;
  let karaokeActive = false;
  const FLOAT_MIN_W = 360;
  const FLOAT_MIN_H = 130;
  const TRACK = { pastSec: 1.0, aheadSec: 3.2, leftPad: 36, topPad: 8, bottomPad: 8 };

  function trackPanelUsable() {
    if (document.fullscreenElement) return false;
    if (!trackHost || !trackHost.isConnected) return false;
    if (floatMinimized) return true;
    const r = trackHost.getBoundingClientRect();
    return r.width > 80 && r.height > 20 && r.bottom > 0 && r.top < window.innerHeight;
  }

  function buildTrackPanel() {
    trackHost = document.createElement('div');
    trackHost.id = 'bk-track-host';
    trackHost.style.cssText = `position:fixed;right:16px;bottom:70px;z-index:2147482000;display:none;width:${floatW}px;height:${floatH}px;`;
    const root = trackHost.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = PANEL_STYLE;
    root.appendChild(style);
    const float = document.createElement('div');
    float.className = 'float';
    float.innerHTML = `
      <div class="bar">
        <span class="title">跟唱轨道 <span class="grip">按住标题拖动</span></span>
        <span class="countdown" style="display:none"></span>
        <span class="right">
          <span class="modes"><button class="modeFun" type="button">娱乐</button><button class="modePro" type="button">专业</button></span>
          <button class="minBtn" type="button">收起</button>
        </span>
      </div>
      <div class="body">
        <div class="left">
          <div class="trackWrap"><canvas></canvas></div>
          <div class="readout">点击页面右下角「我要唱歌」开始</div>
        </div>
        <div class="scoreBox">
          <div class="gradeRow"><span class="grade">—</span><span class="total">—</span></div>
          <div class="srow"><span>命中率</span><b class="acc">—</b></div>
          <div class="srow"><span>覆盖度</span><b class="cov">—</b></div>
          <div class="srow"><span>稳定度</span><b class="stab">—</b></div>
          <div class="mode"><span class="tag">无参考模式</span><span class="hint"></span></div>
        </div>
      </div>
      <div class="resize" title="拖动右下角调整大小"></div>`;
    root.appendChild(float);
    trackEls = {
      float,
      bar: float.querySelector('.bar'),
      countdown: float.querySelector('.countdown'),
      body: float.querySelector('.body'),
      minBtn: float.querySelector('.minBtn'),
      modeFun: float.querySelector('.modeFun'),
      modePro: float.querySelector('.modePro'),
      resize: float.querySelector('.resize'),
      canvas: float.querySelector('canvas'),
      readout: float.querySelector('.readout'),
      grade: float.querySelector('.grade'),
      total: float.querySelector('.total'),
      acc: float.querySelector('.acc'),
      cov: float.querySelector('.cov'),
      stab: float.querySelector('.stab'),
      tag: float.querySelector('.tag'),
      hint: float.querySelector('.hint'),
    };
    trackCtx = trackEls.canvas.getContext('2d');
    initFloatDrag();
    initFloatResize();
    trackEls.minBtn.addEventListener('click', () => setMinimized(!floatMinimized, true));
    trackEls.modeFun.addEventListener('click', () => setTrackMode('fun', true));
    trackEls.modePro.addEventListener('click', () => setTrackMode('pro', true));
    setTrackMode(trackMode, false);
  }

  function setTrackMode(mode, save) {
    trackMode = mode === 'pro' ? 'pro' : 'fun';
    if (trackEls) {
      trackEls.float.classList.toggle('fun', trackMode === 'fun');
      trackEls.float.classList.toggle('pro', trackMode === 'pro');
      if (trackEls.modeFun) trackEls.modeFun.classList.toggle('active', trackMode === 'fun');
      if (trackEls.modePro) trackEls.modePro.classList.toggle('active', trackMode === 'pro');
    }
    updateScoreBox();
    updateReadout();
    if (save) saveFloatState();
  }

  function clampFloatSize(w, h) {
    const maxW = Math.max(FLOAT_MIN_W, window.innerWidth - 8);
    const maxH = Math.max(FLOAT_MIN_H, window.innerHeight - 36);
    return {
      w: Math.max(FLOAT_MIN_W, Math.min(maxW, Math.round(w))),
      h: Math.max(FLOAT_MIN_H, Math.min(maxH, Math.round(h))),
    };
  }

  function applyFloatSize(w, h) {
    const c = clampFloatSize(w, h);
    floatW = c.w;
    floatH = c.h;
    if (!trackHost) return;
    trackHost.style.width = `${floatW}px`;
    if (floatMinimized) {
      trackHost.style.height = 'auto';
      if (trackEls && trackEls.float) trackEls.float.style.height = 'auto';
    } else {
      trackHost.style.height = `${floatH}px`;
      if (trackEls && trackEls.float) trackEls.float.style.height = '100%';
    }
  }

  function initFloatDrag() {
    if (floatDragBound || !trackEls) return;
    floatDragBound = true;
    const bar = trackEls.bar;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let startL = 0;
    let startT = 0;
    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('button')) return;
      const rect = trackHost.getBoundingClientRect();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      startL = rect.left;
      startT = rect.top;
      try {
        bar.setPointerCapture(e.pointerId);
      } catch (err) {}
      e.preventDefault();
      e.stopPropagation();
    };
    const onMove = (e) => {
      if (!dragging) return;
      const w = trackHost.offsetWidth || 600;
      const h = floatMinimized ? 32 : trackHost.offsetHeight || 60;
      let left = startL + (e.clientX - startX);
      let top = startT + (e.clientY - startY);
      left = Math.max(0, Math.min(window.innerWidth - w, left));
      top = Math.max(0, Math.min(window.innerHeight - Math.min(h, 36), top));
      trackHost.style.left = `${left}px`;
      trackHost.style.top = `${top}px`;
      trackHost.style.right = 'auto';
      trackHost.style.bottom = 'auto';
      e.preventDefault();
    };
    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        bar.releasePointerCapture(e.pointerId);
      } catch (err) {}
      saveFloatState();
    };
    bar.addEventListener('pointerdown', onDown);
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', onUp);
    bar.addEventListener('pointercancel', onUp);
  }

  function initFloatResize() {
    if (floatResizeBound || !trackEls || !trackEls.resize) return;
    floatResizeBound = true;
    const handle = trackEls.resize;
    let resizing = false;
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;
    let startL = 0;
    let startT = 0;
    let anchoredLeft = false;
    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      const rect = trackHost.getBoundingClientRect();
      resizing = true;
      startX = e.clientX;
      startY = e.clientY;
      startW = rect.width;
      startH = rect.height;
      startL = rect.left;
      startT = rect.top;
      anchoredLeft = !!(trackHost.style.left && trackHost.style.left !== 'auto');
      try {
        handle.setPointerCapture(e.pointerId);
      } catch (err) {}
      e.preventDefault();
      e.stopPropagation();
    };
    const onMove = (e) => {
      if (!resizing) return;
      let nw = startW + (e.clientX - startX);
      let nh = startH + (e.clientY - startY);
      if (anchoredLeft) {
        nw = Math.min(nw, window.innerWidth - startL - 4);
        nh = Math.min(nh, window.innerHeight - startT - 4);
      }
      const c = clampFloatSize(nw, nh);
      floatW = c.w;
      floatH = c.h;
      trackHost.style.width = `${floatW}px`;
      trackHost.style.height = `${floatH}px`;
      if (trackEls && trackEls.float) trackEls.float.style.height = '100%';
      e.preventDefault();
    };
    const onUp = (e) => {
      if (!resizing) return;
      resizing = false;
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch (err) {}
      applyFloatSize(floatW, floatH);
      saveFloatState();
    };
    handle.addEventListener('pointerdown', onDown);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  function applySavedFloatState(st) {
    if (!trackHost || !st) return;
    if (Number.isFinite(st.width) && Number.isFinite(st.height)) applyFloatSize(st.width, st.height);
    if (Number.isFinite(st.left) && Number.isFinite(st.top)) {
      const w = Math.min(floatW, window.innerWidth);
      const left = Math.max(0, Math.min(window.innerWidth - w, st.left));
      const top = Math.max(0, Math.min(window.innerHeight - 36, st.top));
      trackHost.style.left = `${left}px`;
      trackHost.style.top = `${top}px`;
      trackHost.style.right = 'auto';
      trackHost.style.bottom = 'auto';
    }
    if (st.mode) setTrackMode(st.mode, false);
    if (st.minimized) setMinimized(true, false);
  }

  function loadFloatState() {
    try {
      chrome.storage.local.get('bkFloat', (got) => {
        if (chrome.runtime.lastError) return;
        if (got && got.bkFloat) applySavedFloatState(got.bkFloat);
      });
    } catch (e) {}
  }

  function saveFloatState() {
    if (!trackHost) return;
    const st = {
      minimized: floatMinimized,
      width: Math.round(floatW),
      height: Math.round(floatH),
      mode: trackMode,
    };
    if (trackHost.style.left && trackHost.style.left !== 'auto') {
      st.left = Math.round(parseFloat(trackHost.style.left) || 0);
      st.top = Math.round(parseFloat(trackHost.style.top) || 0);
    }
    try {
      chrome.storage.local.set({ bkFloat: st });
    } catch (e) {}
  }

  function setMinimized(min, save) {
    floatMinimized = !!min;
    if (trackEls) {
      trackEls.body.style.display = floatMinimized ? 'none' : 'flex';
      trackEls.minBtn.textContent = floatMinimized ? '展开' : '收起';
      trackEls.bar.querySelector('.grip').textContent = floatMinimized ? '按住拖动' : '按住标题拖动';
    }
    applyFloatSize(floatW, floatH);
    if (save) saveFloatState();
    updateHudFromLive();
  }

  function openTrack() {
    if (!trackHost) {
      buildTrackPanel();
      loadFloatState();
    }
    if (trackHost.parentElement !== document.body) {
      try {
        document.body.appendChild(trackHost);
      } catch (e) {
        return;
      }
    }
    if (trackHost.style.display === 'none') trackHost.style.display = 'block';
    karaokeActive = true;
    if (!trackLoopRunning) {
      trackLoopRunning = true;
      requestAnimationFrame(trackFrame);
    }
    requestTrackConfig(false);
    updateScoreBox();
    updateReadout();
    updateHudFromLive();
    updateMenuUi();
  }

  // ───────────────────────── 轨道配置与实时状态 ─────────────────────────
  function applyTrackConfig(cfg) {
    if (!cfg) return;
    if (cfg.resetToken !== trackResetToken) {
      results = new Map();
      micHistory = [];
    }
    trackResetToken = cfg.resetToken;
    trackThreshold = Number(cfg.threshold) || 100;
    trackCfgVersion = cfg.version;
    trackRef = cfg.ref && Array.isArray(cfg.ref.notes) && cfg.ref.notes.length
      ? { notes: cfg.ref.notes, range: cfg.ref.range || { minMidi: 48, maxMidi: 72 } }
      : null;
    updateScoreBox();
    updateReadout();
    updateHudFromLive();
    updateCountdownBadge();
  }

  function requestTrackConfig(force) {
    const now = Date.now();
    if (!force && now - cfgRequestAt < 800) return;
    cfgRequestAt = now;
    bgRequest('getTrackConfig').then((resp) => {
      if (resp && resp.ok && resp.config) applyTrackConfig(resp.config);
    });
  }

  function refNoteAt(nowSec) {
    if (!trackRef) return null;
    const notes = trackRef.notes;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      if (nowSec >= n.s && nowSec <= n.e) return n;
    }
    return null;
  }

  function noteStats(note) {
    let total = 0;
    let voiced = 0;
    let hits = 0;
    for (let i = note.i0; i <= note.i1; i++) {
      const r = results.get(i);
      if (!r) continue;
      total += 1;
      if (r.f0 > 0) {
        voiced += 1;
        if (r.hit) hits += 1;
      }
    }
    return { total, voiced, hits };
  }

  function updateScoreBox() {
    if (!trackEls) return;
    const sc = live.score;
    const scoringOn = live.scoringOn !== false;
    const refMode = !!trackRef;
    const micActive = live.micOn || micPausedByVideo || !!live.micPaused;
    if (trackEls.tag) trackEls.tag.textContent = scoringOn ? (refMode ? '参考模式' : '无参考模式') : '评分已关闭';
    if (trackEls.hint) {
      trackEls.hint.textContent = live.micError
        ? '麦克风不可用'
        : micPausedByVideo
          ? '视频暂停，麦克风已关闭'
          : live.micOn
            ? ''
            : '麦克风未开启';
    }
    if (micActive && scoringOn && sc && sc.hasScore) {
      trackEls.grade.textContent = sc.grade || '—';
      trackEls.total.textContent = String(Math.round(Number(sc.total) || 0));
      trackEls.acc.textContent = sc.mode === 'ref' && sc.accuracy !== null && sc.accuracy !== undefined ? `${Math.round(sc.accuracy)}%` : '—';
      trackEls.cov.textContent = `${Math.round(Number(sc.coverage) || 0)}%`;
      trackEls.stab.textContent = `${Math.round(Number(sc.stability) || 0)}%`;
    } else {
      const counting = micActive && scoringOn && sc && sc.frames > 0;
      trackEls.grade.textContent = counting ? '…' : '—';
      trackEls.total.textContent = '—';
      trackEls.acc.textContent = counting ? '统计中' : '—';
      trackEls.cov.textContent = counting ? '统计中' : '—';
      trackEls.stab.textContent = '—';
    }
  }

  function updateReadout() {
    if (!trackEls) return;
    const v = getVideo();
    const now = v ? v.currentTime || 0 : 0;
    const note = refNoteAt(now);
    if (trackMode === 'fun') {
      let msg;
      const vv = getVideo();
      const playingNow = !!(vv && !vv.paused && !vv.ended);
      const entry = trackRef && playingNow ? findVocalCountdown(now) : null;
      if (!v) msg = '当前页面未检测到视频～';
      else if (live.micError) msg = live.micError;
      else if (micPausedByVideo || live.micPaused) msg = '视频已暂停，麦克风已关闭；继续播放会自动恢复～';
      else if (!live.micOn) msg = live.micStarting ? '正在开启麦克风…' : '打开麦克风，开始跟唱吧～';
      else if (entry) msg = entry.remain > 0 ? `准备跟唱：${entry.label} 秒后开始～` : '开唱啦！';
      else if (!trackRef) msg = karaokeActive ? '当前视频暂无参考，点右下角「我要唱歌」一键生成～' : '跟着感觉唱，开心最重要～';
      else if (!note) msg = '间奏时间，准备下一句～';
      else if (live.f0 > 0) {
        const j = judge(live.f0, note.f0, trackThreshold);
        if (j && j.hit) msg = '音很准，继续保持！';
        else if (j) msg = j.cents > 0 ? '稍微高了一点点，放轻松～' : '稍微低了一点点，加点气～';
        else msg = '跟上旋律～';
      } else {
        msg = '唱起来～';
      }
      trackEls.readout.textContent = msg;
      return;
    }
    let refTxt;
    if (!v) refTxt = '未检测到视频';
    else if (!trackRef) refTxt = '无参考模式';
    else if (note) refTxt = `参考 ${midiToNote(note.midi)}`;
    else refTxt = '参考 —（间奏）';
    let micTxt = '你 —';
    if (live.micOn && live.f0 > 0) {
      const mm = hzToMidi(live.f0);
      micTxt = `你 ${midiToNote(mm)}`;
      if (note) {
        const j = judge(live.f0, note.f0, trackThreshold);
        if (j) micTxt += `（${j.cents >= 0 ? '+' : ''}${Math.round(j.cents)} 音分，${j.hit ? '命中' : j.cents > 0 ? '偏高' : '偏低'}）`;
      }
    }
    trackEls.readout.textContent = `${refTxt} · ${micTxt}`;
  }

  function scoreTextFromLive() {
    const sc = live.score;
    if (!live.micOn) return live.micError ? '麦克风不可用' : '麦克风未开启';
    if (live.scoringOn === false) return '评分已关闭';
    if (!sc) return '未开始评分';
    if (sc.mode === 'ref') {
      if (sc.hasScore) return `命中 ${Math.round(sc.accuracy)}% · 覆盖 ${Math.round(sc.coverage)}% · 总分 ${Math.round(sc.total)} (${sc.grade})`;
      return sc.frames > 0 ? '评分中…' : '等待参考帧…';
    }
    if (sc.hasScore) return `覆盖 ${Math.round(sc.coverage)}% · 稳定 ${Math.round(sc.stability)}% · 总分 ${Math.round(sc.total)} (${sc.grade})`;
    return sc.frames > 0 ? '评分中…' : '未开始评分';
  }

  function updateHudFromLive() {
    const v = getVideo();
    const now = v ? v.currentTime || 0 : 0;
    const note = refNoteAt(now);
    const playing = !!(v && !v.paused && !v.ended);
    let refText = '';
    let refDiff = '';
    let refHit = null;
    if (trackRef && note) {
      refText = `参考 ${midiToNote(note.midi)}`;
      if (live.f0 > 0) {
        const j = judge(live.f0, note.f0, trackThreshold);
        if (j) {
          const c = Math.round(j.cents);
          refDiff = `${c >= 0 ? '+' : ''}${c} 音分 ${j.hit ? '命中' : c > 0 ? '偏高' : '偏低'}`;
          refHit = j.hit;
        }
      } else {
        refDiff = '未唱';
        refHit = false;
      }
    } else if (trackRef) {
      refText = '参考 —';
    }
    const p = live.pitch;
    const noteText = live.micOn && p && p.voiced && p.f0 ? `${midiToNote(hzToMidi(p.f0))} · ${p.f0.toFixed(0)} Hz` : '—';
    renderHud({
      micOn: live.micOn,
      levelPct: live.micOn ? dbToPercent(live.levelDb) : 0,
      levelDb: live.levelDb,
      noteText,
      scoreText: scoreTextFromLive(),
      playing: v ? playing : false,
      recording: !!live.recording,
      recText: live.recording ? fmtTime(live.recSeconds) : '',
      refText,
      refDiff,
      refHit,
    });
  }

  function onState(s) {
    if (!s) return;
    // 新打开的页面在用户点击「我要唱歌 / 伴奏 / 录音」之前（karaokeActive=false）不接收后台全局状态，
    // 避免其他标签页/上一次会话的跟唱窗、麦克风或伴奏模式污染新页面。
    if (!karaokeActive) return;
    live = {
      micOn: !!s.micOn,
      micStarting: !!s.micStarting,
      micPaused: !!s.micPaused,
      micError: s.micError || '',
      f0: Number(s.f0) || 0,
      score: s.score || null,
      scoringOn: s.scoringOn !== false,
      threshold: Number(s.threshold) || 100,
      recording: !!s.recording,
      recSeconds: Number(s.recSeconds) || 0,
      levelDb: Number(s.levelDb) || -90,
      peakDb: Number(s.peakDb) || -90,
      pitch: s.pitch || null,
      refActive: !!s.refActive,
      videoKey: s.videoKey || '',
    };
    if (s.threshold) trackThreshold = Number(s.threshold) || trackThreshold;
    if (Array.isArray(s.frames) && s.frames.length) {
      for (const f of s.frames) {
        if (Array.isArray(f)) results.set(f[0], { f0: f[1], hit: !!f[2] });
        else if (f && f.i !== undefined) results.set(f.i, { f0: f.f0, hit: !!f.hit });
      }
      if (results.size > 20000) {
        let drop = results.size - 15000;
        for (const k of results.keys()) {
          if (drop-- <= 0) break;
          results.delete(k);
        }
      }
    }
    if (s.refVersion !== undefined && s.refVersion !== trackCfgVersion) requestTrackConfig(false);
    if (s.resetToken !== undefined && s.resetToken !== trackResetToken) requestTrackConfig(false);
    if (s.playbackMode !== undefined) {
      const pm = s.playbackMode === 'instrumental' ? 'instrumental' : 'original';
      if (pm !== playbackMode) applyPlaybackUi(pm, getVideo());
    }
    if (s.stemAvailable !== undefined) stemAvailable = !!s.stemAvailable;
    updateMenuUi();
    updateScoreBox();
    updateReadout();
    updateHudFromLive();
  }

  function onProgress(p) {
    if (!p) return;
    if (p.error) {
      if (preparingStart) {
        preparingStart = false;
        setSingBusy(false);
      }
      showProgressError(p.error);
      return;
    }
    if (p.done) {
      if (preparingStart) return; // 等待 bkRefReady -> finalizeStart 统一收尾
      hideProgress();
      setSingBusy(false);
      return;
    }
    if (p.busy) {
      setSingBusy(true);
      showProgress(p);
    }
  }

  function onRefReady(d) {
    const key = pageKey();
    if (d && d.key && d.key !== key) return; // 期间已切换到其他视频
    if (preparingStart) {
      finalizeStart(startToken);
      return;
    }
    setSingBusy(false);
    hideProgress();
    karaokeActive = true;
    openTrack();
    requestTrackConfig(true);
    ensureVideoSyncNow();
  }

  // ───────────────────────── 点击「我要唱歌」：暂停并回到开头 → 准备参考 → 自动开轨道/麦克风/播放 ─────────────────────────
  async function startKaraokeFlow() {
    const v = getVideo();
    if (!v) {
      showProgressError('当前页面未检测到视频，请打开一个 B 站视频页。');
      return;
    }
    hideResultWindow(false);
    finishArmed = false;
    micPausedByVideo = false;
    preparingStart = true;
    const token = ++startToken;
    try {
      v.pause();
    } catch (e) {}
    try {
      v.currentTime = 0;
    } catch (e) {}
    karaokeActive = true;
    lastSyncVideoKey = pageKey();
    ensureVideoSyncNow();
    bgRequest('resetScore');
    setSingBusy(true);
    showProgress({ percent: 2, stage: '检查参考…', elapsed: 0 });
    const key = pageKey();
    const url = location.href;
    const title = getTitle();
    const res = await bgRequest('startKaraoke', { key, url, title });
    if (token !== startToken || !preparingStart) return;
    if (!res || !res.ok) {
      preparingStart = false;
      setSingBusy(false);
      showProgressError((res && res.error) || '启动失败');
      return;
    }
    if (res.ready) {
      await finalizeStart(token);
    }
    // 生成中：等待 bkProgress / bkRefReady 事件
  }

  async function finalizeStart(token) {
    if (!preparingStart || (token !== undefined && token !== startToken)) return;
    preparingStart = false;
    micPausedByVideo = false;
    bgRequest('resetScore');
    openTrack();
    requestTrackConfig(true);
    await bgRequest('micStart');
    hideProgress();
    setSingBusy(false);
    const v = getVideo();
    try {
      if (v) {
        v.currentTime = 0;
        await v.play();
      }
    } catch (e) {
      showProgressError('浏览器阻止了自动播放：请手动点击视频的播放键。');
      return;
    }
    finishArmed = true;
    karaokeActive = true;
    ensureVideoSyncNow();
    updateMenuUi();
  }

  // ───────────────────────── 演唱结束检测与结束处理 ─────────────────────────
  function buildResultSnapshot() {
    const sc = live.score;
    if (!sc || !sc.hasScore || !sc.voicedFrames) return { hasScore: false };
    return {
      hasScore: true,
      grade: sc.grade || '—',
      total: Math.round(Number(sc.total) || 0),
      accuracy: sc.mode === 'ref' ? Math.round(Number(sc.accuracy) || 0) : null,
      coverage: Math.round(Number(sc.coverage) || 0),
      stability: Math.round(Number(sc.stability) || 0),
    };
  }

  function onSongFinished(v) {
    finishArmed = false;
    preparingStart = false;
    micPausedByVideo = false;
    const snapshot = buildResultSnapshot();
    try {
      if (v && !v.paused) v.pause();
    } catch (e) {}
    hideTrackWindow();
    bgRequest('micStop');
    if (playbackMode === 'instrumental' || mutedByUs) {
      applyPlaybackUi('original', v);
      bgRequest('setPlaybackMode', { mode: 'original', key: pageKey() });
    }
    ensureVideoSyncNow();
    showResultWindow(snapshot, true);
    karaokeActive = false;
  }

  function checkSongFinish() {
    if (!karaokeActive || !finishArmed) return;
    const v = getVideo();
    if (!v) return;
    if (v.paused && !v.ended) return;
    const t = v.currentTime || 0;
    const dur = v.duration;
    let finished = false;
    if (v.ended) finished = true;
    else if (Number.isFinite(dur) && dur > 1 && dur - t <= 0.45) finished = true;
    else if (!v.paused && trackRef && trackRef.notes && trackRef.notes.length) {
      const lastEnd = trackRef.notes[trackRef.notes.length - 1].e;
      if (t > lastEnd + 8 && t > 10) finished = true;
    }
    if (finished) onSongFinished(v);
  }

  // ───────────────────────── 原声 / 伴奏 切换 ─────────────────────────
  function applyPlaybackUi(mode, v) {
    playbackMode = mode === 'instrumental' ? 'instrumental' : 'original';
    const video = v || getVideo();
    if (playbackMode === 'instrumental') {
      if (video && !mutedByUs) {
        savedVideoMuted = !!video.muted;
        video.muted = true;
        mutedByUs = true;
      }
    } else if (mutedByUs) {
      if (video) video.muted = savedVideoMuted;
      mutedByUs = false;
    }
    if (video && playbackMode === 'original') {
      try {
        video.volume = clampVol(volumes.original);
      } catch (e) {}
    }
    updateMenuUi();
  }

  async function switchPlayback(mode) {
    const v = getVideo();
    if (!v) return;
    if (mode !== 'instrumental') {
      applyPlaybackUi('original', v);
      bgRequest('setPlaybackMode', { mode: 'original', key: pageKey() });
      ensureVideoSyncNow();
      return;
    }
    if (playbackMode === 'instrumental') return;
    stemBusy = true;
    updateMenuUi();
    karaokeActive = true;
    ensureVideoSyncNow();
    const key = pageKey();
    const res = await bgRequest('setPlaybackMode', { mode: 'instrumental', key, url: location.href, title: getTitle(), volume: volumes.instrumental });
    stemBusy = false;
    updateMenuUi();
    if (res && res.ok) {
      applyPlaybackUi('instrumental', v);
      openTrack();
      requestTrackConfig(false);
      ensureVideoSyncNow();
      return;
    }
    if (res && res.needStem) {
      await requestGenerateStem();
      return;
    }
    showProgressError((res && res.error) || '伴奏切换失败');
  }

  async function requestGenerateStem() {
    const v = getVideo();
    if (!v) return;
    const key = pageKey();
    const url = location.href;
    const title = getTitle();
    karaokeActive = true;
    ensureVideoSyncNow();
    stemBusy = true;
    updateMenuUi();
    showProgress({ percent: 3, stage: '连接本地参考助手…', elapsed: 0, title: '正在生成伴奏…' });
    const res = await bgRequest('generateStem', { key, url, title });
    stemBusy = false;
    updateMenuUi();
    if (!res || !res.ok) {
      showProgressError((res && res.error) || '伴奏生成失败');
      return;
    }
    hideProgress();
    const r2 = await bgRequest('setPlaybackMode', { mode: 'instrumental', key, url, title, volume: volumes.instrumental });
    if (r2 && r2.ok) {
      applyPlaybackUi('instrumental', getVideo());
      openTrack();
      requestTrackConfig(false);
      ensureVideoSyncNow();
    } else {
      showProgressError((r2 && r2.error) || '伴奏加载失败');
    }
  }

  function hideTrackWindow() {
    if (trackHost) trackHost.style.display = 'none';
    updateMenuUi();
    updateHudFromLive();
  }

  function toggleTrackWindow() {
    if (trackHost && trackHost.isConnected && trackHost.style.display !== 'none') {
      hideTrackWindow();
      return;
    }
    openTrack();
    updateMenuUi();
  }

  // ───────────────────────── 视频同步 ─────────────────────────
  let syncTimer = null;

  // 同页切换新视频/分 P：等同于演唱结束（结算、停麦克风、关轨道、恢复原声）
  function handleVideoSwitch(prevKey, newVideo) {
    const wasSinging = karaokeActive && (finishArmed || !!(live.score && live.score.hasScore) || micPausedByVideo);
    const snapshot = wasSinging ? buildResultSnapshot() : null;
    if (playbackMode === 'instrumental' || mutedByUs) {
      if (mutedByUs && newVideo) {
        try {
          newVideo.muted = savedVideoMuted;
        } catch (e) {}
      }
      mutedByUs = false;
      playbackMode = 'original';
      savedVideoMuted = false;
      bgRequest('setPlaybackMode', { mode: 'original' });
    }
    if (karaokeActive || preparingStart || finishArmed || trackHost) {
      preparingStart = false;
      finishArmed = false;
      micPausedByVideo = false;
      hideTrackWindow();
      hideProgress();
      hideResultWindow(false);
      setSingBusy(false);
      bgRequest('micStop');
      bgRequest('resetScore');
      trackRef = null;
      results = new Map();
      micHistory = [];
      live = {
        micOn: false,
        micStarting: false,
        micPaused: false,
        micError: '',
        f0: 0,
        score: null,
        scoringOn: live.scoringOn,
        threshold: live.threshold,
        recording: false,
        recSeconds: 0,
        levelDb: -90,
        peakDb: -90,
        pitch: null,
        refActive: false,
        videoKey: '',
      };
      karaokeActive = false;
      updateMenuUi();
      updateScoreBox();
      updateReadout();
      updateHudFromLive();
      if (wasSinging) {
        if (newVideo) {
          try {
            newVideo.pause();
          } catch (e) {}
        }
        showResultWindow(snapshot || { hasScore: false }, true);
      }
    }
    stemAvailable = false;
    updateMenuUi();
  }

  // 演唱中视频暂停 → 关闭麦克风（保留跟唱窗与评分状态）；视频继续播放 → 自动重新开启麦克风
  function checkVideoPauseResume() {
    if (!karaokeActive || !finishArmed) return;
    const v = getVideo();
    if (!v) return;
    const paused = v.paused && !v.ended;
    if (paused && !micPausedByVideo) {
      if (live.micOn || live.micStarting) {
        micPausedByVideo = true;
        bgRequest('micPause');
        updateMenuUi();
        updateScoreBox();
        updateReadout();
        updateHudFromLive();
      }
    } else if (!paused && micPausedByVideo) {
      micPausedByVideo = false;
      bgRequest('micResume').then((r) => {
        if (r && !r.ok) showProgressError(`麦克风恢复失败：${r.error || '未知错误'}`);
      });
    }
  }

  function ensureVideoSyncNow() {
    const v = getVideo();
    const key = v ? pageKey() : '';
    if (lastSyncVideoKey && key !== lastSyncVideoKey) {
      handleVideoSwitch(lastSyncVideoKey, v);
    }
    lastSyncVideoKey = key;
    bgFire({
      type: 'updateVideo',
      video: {
        key,
        url: v ? location.href : '',
        title: v ? getTitle() : '',
        playing: !!(v && !v.paused && !v.ended),
        currentTime: v ? v.currentTime || 0 : 0,
        wall: Date.now(),
        hasVideo: !!v,
        volume: playbackMode === 'instrumental' ? volumes.instrumental : v ? v.volume : 1,
        playbackRate: v ? v.playbackRate || 1 : 1,
      },
    });
  }

  function startVideoSyncLoop() {
    if (syncTimer) return;
    syncTimer = setInterval(() => {
      if (karaokeActive) ensureVideoSyncNow();
      checkSongFinish();
      checkVideoPauseResume();
    }, 300);
  }

  // ───────────────────────── 跟唱轨道绘制 ─────────────────────────
  function drawRoundRect(ctx, x, y, w, h, r) {
    if (typeof ctx.roundRect === 'function') {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, r);
      ctx.fill();
      return;
    }
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
    ctx.fill();
  }

  // 人声出现前 3 秒倒计时：首次人声进入，或长间奏（≥4 秒无参考音符）后的再次进入
  function findVocalCountdown(nowSec) {
    if (!trackRef || !trackRef.notes || !trackRef.notes.length) return null;
    const notes = trackRef.notes;
    for (let i = 0; i < notes.length; i++) {
      const n = notes[i];
      const prev = i > 0 ? notes[i - 1] : null;
      const isEntry = !prev || n.s - prev.e >= 4.0;
      if (!isEntry) continue;
      const remain = n.s - nowSec;
      if (remain > 3.0) return null; // 下一个进入点还早
      if (remain < -0.4) continue; // 已过该进入点
      return { remain, label: remain <= 0 ? '开始！' : String(Math.min(3, Math.ceil(remain))) };
    }
    return null;
  }

  let lastCountdownKey = '';

  // 倒计时提示：标题栏脉冲徽标 + 窗口金色描边 + 读出行文字（不覆盖音高条与右侧评分卡）
  function updateCountdownBadge() {
    if (!trackEls || !trackEls.countdown) return;
    const v = getVideo();
    const playing = !!(v && !v.paused && !v.ended);
    const now = v ? v.currentTime || 0 : 0;
    const cd = trackRef && playing ? findVocalCountdown(now) : null;
    const text = cd ? (cd.remain > 0 ? `准备跟唱 ${cd.label}` : '开始！') : '';
    if (text === lastCountdownKey) return;
    lastCountdownKey = text;
    if (text) {
      trackEls.countdown.textContent = text;
      trackEls.countdown.style.display = '';
      trackEls.float.classList.add('counting');
    } else {
      trackEls.countdown.style.display = 'none';
      trackEls.float.classList.remove('counting');
    }
  }

  function drawTrack() {
    if (!trackEls || !trackCtx) return;
    const v = getVideo();
    const canvas = trackEls.canvas;
    const ctx = trackCtx;
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight;
    if (cssW < 20 || cssH < 20) return;
    const bw = Math.round(cssW * dpr);
    const bh2 = Math.round(cssH * dpr);
    if (canvas.width !== bw || canvas.height !== bh2) {
      canvas.width = bw;
      canvas.height = bh2;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    ctx.fillStyle = '#12141d';
    ctx.fillRect(0, 0, cssW, cssH);

    const nowSec = v ? v.currentTime || 0 : 0;
    const playing = !!(v && !v.paused && !v.ended);
    if (lastTrackTime !== null && v && (nowSec < lastTrackTime - 0.05 || nowSec - lastTrackTime > 0.8)) {
      results = new Map();
      micHistory = [];
    }
    lastTrackTime = nowSec;

    const range = trackRef ? trackRef.range : { minMidi: 48, maxMidi: 72 };
    const funMode = trackMode === 'fun';
    const leftPad = funMode ? 10 : TRACK.leftPad;
    const topPad = TRACK.topPad;
    const bottomPad = TRACK.bottomPad;
    const plotW = Math.max(40, cssW - leftPad - 2);
    const playheadX = leftPad + plotW * (TRACK.pastSec / (TRACK.pastSec + TRACK.aheadSec));
    const pxPerSec = plotW / (TRACK.pastSec + TRACK.aheadSec);
    const topY = topPad + 4;
    const bottomY = cssH - bottomPad - 4;
    const span = range.maxMidi - range.minMidi || 1;
    const yFor = (midi) => bottomY - ((midi - range.minMidi) / span) * (bottomY - topY);
    const clampY = (y) => Math.max(topPad, Math.min(cssH - bottomPad, y));
    const pxPerSemi = (bottomY - topY) / span;

    if (!funMode) {
      ctx.font = '9px Consolas, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const labelStep = span > 14 ? 2 : 1;
      for (let m = range.minMidi; m <= range.maxMidi; m++) {
        const y = clampY(yFor(m));
        const isC = ((m % 12) + 12) % 12 === 0;
        ctx.strokeStyle = isC ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.04)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(leftPad, Math.round(y) + 0.5);
        ctx.lineTo(cssW - 1, Math.round(y) + 0.5);
        ctx.stroke();
        if (m % labelStep === 0) {
          ctx.fillStyle = isC ? '#aeb6cf' : '#5f6780';
          ctx.fillText(midiToNote(m), leftPad - 4, y);
        }
      }
    }

    if (trackRef) {
      const visibleStart = nowSec - TRACK.pastSec;
      const visibleEnd = nowSec + TRACK.aheadSec;
      for (const note of trackRef.notes) {
        if (note.e < visibleStart || note.s > visibleEnd) continue;
        const x1 = playheadX + (note.s - nowSec) * pxPerSec;
        const x2 = playheadX + (note.e - nowSec) * pxPerSec;
        const y = clampY(yFor(note.midi));
        const bh = funMode ? Math.max(10, Math.min(24, pxPerSemi * 0.8)) : Math.max(6, Math.min(18, pxPerSemi * 0.62));
        let fill;
        let alpha = 1;
        let glow = false;
        if (nowSec >= note.s && nowSec <= note.e) {
          fill = '#ffd94d';
          glow = true;
        } else if (note.s > nowSec) {
          fill = '#e6b800';
          alpha = 0.55;
        } else {
          const res = noteStats(note);
          if (!res.total || res.voiced === 0) {
            fill = '#3c425c';
            alpha = 0.85;
          } else if (res.hits >= res.voiced * 0.5) {
            fill = '#35d07f';
            alpha = 0.85;
          } else {
            fill = '#ff6b6b';
            alpha = 0.85;
          }
        }
        const rx1 = Math.max(leftPad, x1);
        const rx2 = Math.min(cssW, x2);
        if (rx2 - rx1 < 1.5) continue;
        if (glow) {
          ctx.shadowColor = 'rgba(255,217,77,0.75)';
          ctx.shadowBlur = funMode ? 14 : 10;
        }
        ctx.globalAlpha = alpha;
        ctx.fillStyle = fill;
        drawRoundRect(ctx, rx1, y - bh / 2, rx2 - rx1, bh, Math.min(bh / 2, (rx2 - rx1) / 2));
        ctx.globalAlpha = 1;
        ctx.shadowBlur = 0;
        ctx.shadowColor = 'transparent';
      }
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(Math.round(playheadX) + 0.5, topPad);
    ctx.lineTo(Math.round(playheadX) + 0.5, cssH - bottomPad);
    ctx.stroke();

    const note = refNoteAt(nowSec);
    if (live.micOn && live.f0 > 0) {
      const micMidi = hzToMidi(live.f0);
      const refMidi = note ? hzToMidi(note.f0) : (range.minMidi + range.maxMidi) / 2;
      const folded = foldMidi(micMidi, refMidi);
      const y = clampY(yFor(folded));
      let color = '#ffd94d';
      if (note) {
        const j = judge(live.f0, note.f0, trackThreshold);
        if (j) color = j.hit ? '#5be49b' : '#ff8a8a';
      }
      const t = Date.now();
      if (playing) micHistory.push({ t, y, color });
      while (micHistory.length && t - micHistory[0].t > 320) micHistory.shift();
      if (micHistory.length > 40) micHistory.shift();
      for (let i = 0; i < micHistory.length; i++) {
        const a = (i + 1) / micHistory.length;
        ctx.globalAlpha = a * 0.35;
        ctx.fillStyle = micHistory[i].color;
        ctx.beginPath();
        ctx.arc(playheadX, micHistory[i].y, 2 + a * 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.shadowColor = color;
      ctx.shadowBlur = 12;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(playheadX, y, 5.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(playheadX, y, 5.5, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      micHistory = [];
    }
    updateCountdownBadge();
  }

  function trackFrame() {
    try {
      if (!floatMinimized && trackHost && trackHost.isConnected && trackHost.style.display !== 'none') drawTrack();
    } catch (e) {}
    requestAnimationFrame(trackFrame);
  }

  // ───────────────────────── 录音 WAV 分片下载 ─────────────────────────
  const wavPending = new Map();

  function handleWavChunk(d) {
    if (!d || d.id === undefined) return;
    let item = wavPending.get(d.id);
    if (!item) {
      item = { name: d.filename || 'BiliKaraoke/recording.wav', chunks: new Array(d.total || 1), got: 0, total: d.total || 1 };
      wavPending.set(d.id, item);
    }
    if (typeof d.seq === 'number' && d.seq >= 0 && d.seq < item.total) {
      if (!item.chunks[d.seq]) item.got += 1;
      item.chunks[d.seq] = d.data || '';
    }
    if (item.got >= item.total) {
      wavPending.delete(d.id);
      try {
        const bin = atob(item.chunks.join(''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const blob = new Blob([bytes], { type: 'audio/wav' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = String(item.name).split('/').pop() || 'recording.wav';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } catch (e) {}
    }
  }

  // ───────────────────────── 启动与消息 ─────────────────────────
  ensureSingButton();
  startVideoSyncLoop();
  bgFire({ type: 'registerTab' });

  // 页面 SPA 切换/重排时确保按钮与进度卡片存在
  setInterval(() => {
    ensureSingButton();
    if (progressHost && progressHost.style.display !== 'none' && progressHost.parentElement !== document.body) {
      try {
        document.body.appendChild(progressHost);
      } catch (e) {}
    }
    if (trackHost && trackHost.parentElement !== document.body) {
      try {
        document.body.appendChild(trackHost);
      } catch (e) {}
    }
  }, 800);

  window.addEventListener('resize', () => {
    applyFloatSize(floatW, floatH);
    if (trackHost && trackHost.style.left && trackHost.style.left !== 'auto') {
      const w = Math.min(floatW, window.innerWidth);
      const left = Math.max(0, Math.min(window.innerWidth - w, parseFloat(trackHost.style.left) || 0));
      const top = Math.max(0, Math.min(window.innerHeight - 36, parseFloat(trackHost.style.top) || 0));
      trackHost.style.left = `${left}px`;
      trackHost.style.top = `${top}px`;
    }
  });

  window.addEventListener('fullscreenchange', () => {
    if (hudHost) ensureHudAttached();
    updateHudFromLive();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'bkGetState') {
      sendResponse(getState());
    } else if (msg.type === 'bkState') {
      onState(msg.data);
    } else if (msg.type === 'bkProgress') {
      onProgress(msg.data);
    } else if (msg.type === 'bkRefReady') {
      onRefReady(msg.data);
    } else if (msg.type === 'bkSaveWavChunk') {
      handleWavChunk(msg.data);
    }
  });

  // 离开/刷新页面时通知后台停止本页面的跟唱会话（麦克风、伴奏），避免新页面被残留状态影响
  window.addEventListener('pagehide', () => {
    if (karaokeActive) {
      try {
        bgFire({ type: 'pageLeave', key: pageKey() });
      } catch (e) {}
    }
  });

  // 首次拉取一次状态（若后台已有参考/麦克风在运行）
  setTimeout(() => {
    if (!karaokeActive) return;
    bgRequest('getState').then((resp) => {
      if (resp && resp.ok && resp.state) onState(resp.state);
    });
  }, 600);
})();
