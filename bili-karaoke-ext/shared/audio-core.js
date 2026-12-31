// 音频算法核心（与桌面版 src/maidong_mic.py 保持一致的口径）
// - 电平：RMS/峰值 dBFS
// - 音高：YIN（差分函数 + CMNDF + 抛物线插值）
// - 评分：无参考旋律，覆盖度 60% + 稳定度 40%（口径参考 qingchencloud/shengyu-ktv，MIT）
// 参考：de Cheveigné & Kawahara (2002) YIN；librosa.pyin / aubio 同族算法。

export const SAMPLE_RATE = 44100;
export const ANALYSIS_WIN = 2048;
export const ANALYSIS_HOP = 1024;
export const FMIN = 75.0;
export const FMAX = 1100.0;
export const VOICE_GATE_DB = -42.0;
export const VOICED_CLARITY = 0.35;
export const STABLE_CENTS = 100.0;
export const MIN_DB = -60.0;
export const MIN_SCORE_FRAMES = 10;
export const SCORE_WEIGHTS = { coverage: 0.6, stability: 0.4 };

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** 计算一块采样的电平，返回 {rmsDb, peakDb}（dBFS，下限 -90）。 */
export function computeLevelDb(block) {
  const n = block.length;
  if (!n) return { rmsDb: -90, peakDb: -90 };
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const v = block[i];
    sum += v * v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sum / n);
  const rmsDb = 20 * Math.log10(Math.max(rms, 1e-9));
  const peakDb = 20 * Math.log10(Math.max(peak, 1e-9));
  return { rmsDb: Math.max(rmsDb, -90), peakDb: Math.max(peakDb, -90) };
}

/** 频率 -> 音名（十二平均律，A4=440Hz）。 */
export function hzToNote(freq) {
  if (!freq || freq <= 0) return '';
  const midi = Math.round(69 + 12 * Math.log2(freq / 440.0));
  const idx = ((midi % 12) + 12) % 12;
  const oct = Math.floor((midi - idx) / 12) - 1;
  return NOTE_NAMES[idx] + oct;
}

/**
 * YIN 基频估计。
 * @param {Float32Array} frame 采样帧（建议 2048 点）
 * @param {number} sr 采样率
 * @returns {{f0: number|null, clarity: number}} f0 为 Hz；无声/超出范围时为 null
 */
export function pitchYin(frame, sr, fmin = FMIN, fmax = FMAX, threshold = 0.15) {
  const n = frame.length;
  const w = n >> 1;
  const tauMin = Math.max(2, Math.floor(sr / fmax));
  const tauMax = Math.min(Math.floor(sr / fmin), w - 1);
  if (tauMax <= tauMin) return { f0: null, clarity: 0 };

  // 差分函数 d(tau) = sum_{j<w} (x[j] - x[j+tau])^2
  const d = new Float64Array(tauMax + 1);
  for (let tau = 0; tau <= tauMax; tau++) {
    let sum = 0;
    for (let j = 0; j < w; j++) {
      const diff = frame[j] - frame[j + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }
  // 累积均值归一化 CMNDF
  const cmndf = new Float64Array(tauMax + 1);
  cmndf[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += d[tau];
    cmndf[tau] = running > 1e-12 ? (d[tau] * tau) / running : 1;
  }
  // 第一个低于阈值的谷；
  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (cmndf[t] < threshold) {
      tau = t;
      break;
    }
  }
  if (tau >= 0) {
    while (tau + 1 <= tauMax && cmndf[tau + 1] < cmndf[tau]) tau++;
  } else {
    tau = tauMin;
    for (let t = tauMin + 1; t <= tauMax; t++) {
      if (cmndf[t] < cmndf[tau]) tau = t;
    }
  }
  // 抛物线插值细化周期
  const y0 = d[tau - 1];
  const y1 = d[tau];
  const y2 = tau + 1 < d.length ? d[tau + 1] : d[tau];
  const denom = y0 - 2 * y1 + y2;
  let shift = Math.abs(denom) > 1e-12 ? (0.5 * (y0 - y2)) / denom : 0;
  if (shift > 1) shift = 1;
  if (shift < -1) shift = -1;
  const f0 = sr / (tau + shift);
  const clarity = Math.min(1, Math.max(0, 1 - cmndf[tau]));
  if (!Number.isFinite(f0) || f0 < fmin || f0 > fmax) return { f0: null, clarity };
  return { f0, clarity };
}

export function gradeOf(score, hasScore) {
  if (!hasScore) return '—';
  if (score >= 90) return 'S';
  if (score >= 80) return 'A';
  if (score >= 65) return 'B';
  if (score >= 50) return 'C';
  return 'D';
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * 跟唱评分器：只在 playing=true 时累计；无参考旋律口径。
 * 覆盖度 = 有声帧 / 总帧；稳定度 = 相对最近 5 个有声帧中位音高 ±100 音分内 / 有声帧。
 */
export class ScoreTracker {
  constructor({ scoring = true } = {}) {
    this.scoring = scoring;
    this.playing = false;
    this.total = 0;
    this.voiced = 0;
    this.stable = 0;
    this.recentCents = [];
    this.startedAt = Date.now();
  }

  setPlaying(playing) {
    const p = !!playing;
    if (p && !this.playing) this.startedAt = Date.now();
    this.playing = p;
  }

  reset() {
    this.total = 0;
    this.voiced = 0;
    this.stable = 0;
    this.recentCents = [];
    this.startedAt = Date.now();
  }

  addFrame(voiced, f0) {
    if (!this.scoring || !this.playing) return;
    this.total += 1;
    if (voiced && f0) {
      this.voiced += 1;
      const cents = 1200 * Math.log2(f0 / 440.0);
      if (!this.recentCents.length) {
        this.stable += 1;
      } else if (Math.abs(cents - median(this.recentCents)) <= STABLE_CENTS) {
        this.stable += 1;
      }
      this.recentCents.push(cents);
      if (this.recentCents.length > 5) this.recentCents.shift();
    } else if (this.recentCents.length) {
      this.recentCents.shift();
    }
  }

  snapshot() {
    const hasScore = this.total >= MIN_SCORE_FRAMES;
    const coverage = this.total ? (100 * this.voiced) / this.total : 0;
    const stability = this.voiced ? (100 * this.stable) / this.voiced : 0;
    const total = this.voiced ? SCORE_WEIGHTS.coverage * coverage + SCORE_WEIGHTS.stability * stability : 0;
    return {
      hasScore,
      coverage,
      stability,
      total,
      grade: gradeOf(total, hasScore && this.voiced > 0),
      frames: this.total,
      voicedFrames: this.voiced,
      seconds: (Date.now() - this.startedAt) / 1000,
    };
  }
}

/** 电平映射到 0..100 显示百分比（-60 dBFS .. 0 dBFS）。 */
export function dbToPercent(db) {
  return Math.max(0, Math.min(100, Math.round(((db - MIN_DB) / (0 - MIN_DB)) * 100)));
}

/**
 * Float32 采样块 -> 16-bit 单声道 PCM WAV（ArrayBuffer）。
 * @param {Float32Array[]} chunks
 * @param {number} sr 采样率
 */
export function floatChunksToWav(chunks, sr) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const buf = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, total * 2, true);
  let off = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      let s = c[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      view.setInt16(off, Math.round(s * 32767), true);
      off += 2;
    }
  }
  return buf;
}
