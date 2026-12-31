// 参考评分核心：把麦克风音高与参考旋律曲线逐帧比对。
// 参考曲线来自 ref-builder/build_ref.py 导出的 .bkref.json：
// 同一 B 站视频音频 → 人声分离 → YIN 逐帧 F0（0 表示无参考音高/间奏）。
// 口径：命中率 60% + 覆盖度 25% + 稳定度 15%；命中 = 与参考偏差 ≤ 阈值音分。
// 音高差先折叠到 [-600, 600) 音分，允许整体低/高八度演唱，不因八度误判扣分。

import { MIN_SCORE_FRAMES, STABLE_CENTS, gradeOf } from './audio-core.js';

export const REF_WEIGHTS = { accuracy: 0.6, coverage: 0.25, stability: 0.15 };
export const REF_DEFAULT_THRESHOLD_CENTS = 100;
export const REF_STRICT_THRESHOLD_CENTS = 50;

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** 音分差折叠到 [-600, 600)（允许八度差异）。 */
export function foldCents(cents) {
  let c = cents % 1200;
  if (c >= 600) c -= 1200;
  if (c < -600) c += 1200;
  return c;
}

/** 解析并校验 .bkref.json，输出运行期结构（f0 为 Float32Array，0=无声）。 */
export function parseReference(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('参考文件不是有效的 JSON 对象');
  if (raw.version !== 1) throw new Error(`不支持的参考文件版本：${raw.version}`);
  const hopMs = Number(raw.hopMs);
  if (!(hopMs > 0)) throw new Error('参考文件缺少有效的 hopMs');
  const startMs = Number(raw.startMs) || 0;
  const arr = raw.f0;
  if (!(Array.isArray(arr) || arr instanceof Float32Array) || !arr.length) {
    throw new Error('参考文件缺少 f0 音高曲线');
  }
  const f0 = new Float32Array(arr.length);
  for (let i = 0; i < arr.length; i++) {
    const v = Number(arr[i]);
    f0[i] = Number.isFinite(v) && v > 0 ? v : 0;
  }
  return {
    version: 1,
    title: String(raw.title || ''),
    source: String(raw.source || ''),
    duration: Number(raw.duration) || (arr.length * hopMs) / 1000,
    startMs,
    hopMs,
    f0,
  };
}

/**
 * 查询视频时间 tSec 对应的参考音高：取最近帧，该帧无声（间奏/换气）或越界时返回 null。
 * @returns {{f0:number, index:number, refT:number}|null}
 */
export function refF0At(ref, tSec) {
  if (!ref || !ref.f0 || !ref.f0.length) return null;
  const idxF = (tSec * 1000 - ref.startMs) / ref.hopMs;
  if (!Number.isFinite(idxF)) return null;
  const i = Math.round(idxF);
  if (i < 0 || i >= ref.f0.length) return null;
  const f = ref.f0[i];
  if (!(f > 0)) return null;
  return { f0: f, index: i, refT: (ref.startMs + i * ref.hopMs) / 1000 };
}

/**
 * 参考评分器：只在参考有声的帧上统计。
 * - 命中率 accuracy = 命中帧（|折叠音分差| ≤ thresholdCents）/ 参考有声帧
 * - 覆盖度 coverage = 唱出有声（麦克风有声）/ 参考有声帧
 * - 稳定度 stability = 有声帧中相对最近 5 个有声帧中位音高 ±100 音分内占比
 */
export class RefScoreTracker {
  constructor({ thresholdCents = REF_DEFAULT_THRESHOLD_CENTS, scoring = true, ref = null } = {}) {
    this.thresholdCents = thresholdCents;
    this.scoring = scoring;
    this.ref = ref;
    this.reset();
  }

  setRef(ref) {
    this.ref = ref || null;
    this.reset();
  }

  setThreshold(cents) {
    const v = Number(cents);
    this.thresholdCents = v > 0 ? v : REF_DEFAULT_THRESHOLD_CENTS;
  }

  reset() {
    this.totalRef = 0;
    this.voicedRef = 0;
    this.hits = 0;
    this.stable = 0;
    this.recentCents = [];
    this.biasSum = 0;
    this.biasCount = 0;
    this.last = null;
    this.startedAt = Date.now();
  }

  addFrame(vtSec, voiced, f0) {
    if (!this.scoring || !this.ref) return;
    if (vtSec === null || vtSec === undefined || !Number.isFinite(vtSec)) {
      this.last = null;
      return;
    }
    const rf = refF0At(this.ref, vtSec);
    if (!rf) {
      this.last = null;
      return;
    }
    this.totalRef += 1;
    if (!(voiced && f0 > 0)) {
      if (this.recentCents.length) this.recentCents.shift();
      this.last = { refF0: rf.f0, playerF0: 0, cents: null, hit: false, refT: rf.refT, index: rf.index };
      return;
    }
    this.voicedRef += 1;
    const raw = 1200 * Math.log2(f0 / rf.f0);
    const cents = foldCents(raw);
    const hit = Math.abs(cents) <= this.thresholdCents;
    if (hit) this.hits += 1;
    this.biasSum += cents;
    this.biasCount += 1;

    const absCents = 1200 * Math.log2(f0 / 440.0);
    if (!this.recentCents.length) {
      this.stable += 1;
    } else if (Math.abs(absCents - median(this.recentCents)) <= STABLE_CENTS) {
      this.stable += 1;
    }
    this.recentCents.push(absCents);
    if (this.recentCents.length > 5) this.recentCents.shift();

    this.last = { refF0: rf.f0, playerF0: f0, cents, hit, refT: rf.refT, index: rf.index };
  }

  snapshot() {
    const hasScore = this.totalRef >= MIN_SCORE_FRAMES;
    const accuracy = this.totalRef ? (100 * this.hits) / this.totalRef : 0;
    const coverage = this.totalRef ? (100 * this.voicedRef) / this.totalRef : 0;
    const stability = this.voicedRef ? (100 * this.stable) / this.voicedRef : 0;
    const total = this.voicedRef
      ? REF_WEIGHTS.accuracy * accuracy + REF_WEIGHTS.coverage * coverage + REF_WEIGHTS.stability * stability
      : 0;
    return {
      mode: 'ref',
      hasScore,
      accuracy,
      coverage,
      stability,
      total,
      grade: gradeOf(total, hasScore && this.voicedRef > 0),
      frames: this.totalRef,
      voicedFrames: this.voicedRef,
      hits: this.hits,
      meanCents: this.biasCount ? this.biasSum / this.biasCount : 0,
      last: this.last,
      seconds: (Date.now() - this.startedAt) / 1000,
    };
  }
}

/** 参考文件里有声帧占比（用于界面显示信息）。 */
export function refVoicedRatio(ref) {
  if (!ref || !ref.f0 || !ref.f0.length) return 0;
  let n = 0;
  for (let i = 0; i < ref.f0.length; i++) if (ref.f0[i] > 0) n += 1;
  return n / ref.f0.length;
}
