// KTV 跟唱轨道（音高条）核心：把参考 f0 曲线切成音符横条，并提供显示坐标换算。
// 与评分口径解耦：评分仍在 ref-score.js，本模块只负责「画什么、画在哪」。

import { foldCents } from './ref-score.js';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function hzToMidi(f0) {
  return 69 + 12 * Math.log2(f0 / 440.0);
}

/** midi（可为小数）→ 最近半音的整数 midi。 */
export function roundedMidi(midi) {
  return Math.round(midi);
}

/** 整数 midi → 音名，如 69 → A4。 */
export function midiToNoteName(midi) {
  const m = Math.round(midi);
  const idx = ((m % 12) + 12) % 12;
  const oct = Math.floor(m / 12) - 1;
  return NOTE_NAMES[idx] + oct;
}

/**
 * 把歌手（麦克风）midi 折叠到离参考 midi 最近的八度，便于画在参考音高条上。
 * 参考音高未知时 foldMidiToRef(micMidi, null) 原样返回。
 */
export function foldMidiToRef(micMidi, refMidi) {
  if (!Number.isFinite(micMidi)) return null;
  if (refMidi === null || refMidi === undefined || !Number.isFinite(refMidi)) return micMidi;
  return micMidi + 12 * Math.round((refMidi - micMidi) / 12);
}

/**
 * 把参考 f0 曲线切成音符段（带清理，避免 KTV 音高条出现大量杂乱/错误短条）：
 * 1) 八度误判纠正：与 ±350ms 局部中位音高相差 8.5~15.5 半音的帧折回最近八度；
 * 2) 时间窗移动平均（±110ms）抑制颤音在边界抖动，再量化到最近整数半音；
 * 3) 同半音且中间无声间隔 ≤ gapMs(140ms) 的帧合并为同一音符；
 * 4) 短于 minDurMs(110ms) 的碎段：若夹在前后同音高之间则删除并让前后合并（清理 A-B-A 颤音/毛刺），
 *    否则并入前一段（开头并入后一段）；反复迭代直到稳定。
 * @param {{f0: Float32Array|number[], hopMs:number, startMs?:number}} ref
 * @param {{minDurMs?:number, gapMs?:number, octaveWindowMs?:number, avgWindowMs?:number}} [opts]
 * @returns {{startMs:number, endMs:number, f0:number, midi:number}[]}
 */
export function segmentNotes(ref, { minDurMs = 110, gapMs = 140, octaveWindowMs = 350, avgWindowMs = 110 } = {}) {
  if (!ref || !ref.f0 || !ref.f0.length) return [];
  const f0 = ref.f0;
  const hopMs = ref.hopMs;
  const start0 = ref.startMs || 0;
  const n = f0.length;

  // 1) 取有声帧（连续 midi）
  const voiced = [];
  for (let i = 0; i < n; i++) {
    const v = f0[i];
    if (v > 0) voiced.push({ i, midi: hzToMidi(v) });
  }
  if (!voiced.length) return [];

  // 2) 八度误判纠正（只修正与局部中位相差约一个八度的孤立跳变）
  const octWin = Math.max(2, Math.round(octaveWindowMs / hopMs));
  const folded = voiced.map((fr, k) => {
    let lo = k;
    let hi = k;
    while (lo > 0 && fr.i - voiced[lo - 1].i <= octWin) lo--;
    while (hi < voiced.length - 1 && voiced[hi + 1].i - fr.i <= octWin) hi++;
    const vals = [];
    for (let j = lo; j <= hi; j++) vals.push(voiced[j].midi);
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    let m = fr.midi;
    const diff = m - med;
    if (Math.abs(diff) >= 8.5 && Math.abs(diff) <= 15.5) {
      m -= 12 * Math.round(diff / 12);
    }
    return { i: fr.i, midi: m };
  });

  // 3) 移动平均平滑（按时间窗）后量化到最近半音：
  //    - 先取窗内中位数，再只对与中位数相差 ≤1.5 半音的样本求均值（剔除短噪声/八度毛刺对均值的污染）；
  //    - 量化带 0.65 半音迟滞，避免均值在边界附近来回抖动拆出碎条。
  const avgWin = Math.max(0, Math.round(avgWindowMs / hopMs));
  const means = folded.map((fr, k) => {
    if (!avgWin) return fr.midi;
    let lo = k;
    let hi = k;
    while (lo > 0 && fr.i - folded[lo - 1].i <= avgWin) lo--;
    while (hi < folded.length - 1 && folded[hi + 1].i - fr.i <= avgWin) hi++;
    const vals = [];
    for (let j = lo; j <= hi; j++) vals.push(folded[j].midi);
    vals.sort((a, b) => a - b);
    const med = vals[vals.length >> 1];
    let sum = 0;
    let cnt = 0;
    for (let j = 0; j < vals.length; j++) {
      if (Math.abs(vals[j] - med) <= 1.5) {
        sum += vals[j];
        cnt += 1;
      }
    }
    return cnt ? sum / cnt : med;
  });
  const q = new Array(folded.length);
  let curQ = Math.round(means[0]);
  q[0] = curQ;
  for (let k = 1; k < means.length; k++) {
    const m = means[k];
    if (m > curQ + 0.65) curQ = Math.round(m);
    else if (m < curQ - 0.65) curQ = Math.round(m);
    q[k] = curQ;
  }

  const maxGapFrames = Math.max(1, Math.floor(gapMs / hopMs));
  const minFrames = Math.max(1, Math.round(minDurMs / hopMs));

  // 4) 连续同半音（允许夹短无声间隔）成段
  let runs = [];
  for (let k = 0; k < voiced.length; k++) {
    const fr = voiced[k];
    const last = runs[runs.length - 1];
    if (last && last.q === q[k] && fr.i - last.i1 <= maxGapFrames) {
      last.i1 = fr.i + 1;
    } else {
      runs.push({ i0: fr.i, i1: fr.i + 1, q: q[k] });
    }
  }

  // 5) 迭代清理：合并相邻同音高段 → 删除/吸收过短碎段，直到稳定
  for (let pass = 0; pass < 12; pass++) {
    let changed = false;
    // 合并相邻同半音
    const merged = [];
    for (const run of runs) {
      const prev = merged[merged.length - 1];
      if (prev && prev.q === run.q && run.i0 - prev.i1 <= maxGapFrames) {
        prev.i1 = Math.max(prev.i1, run.i1);
        changed = true;
      } else {
        merged.push({ ...run });
      }
    }
    // 吸收/删除短段
    const out = [];
    for (let r = 0; r < merged.length; r++) {
      const run = merged[r];
      const spanFrames = run.i1 - run.i0;
      if (spanFrames >= minFrames) {
        out.push(run);
        continue;
      }
      changed = true;
      const prev = out.length > 0 ? out[out.length - 1] : null;
      const next = r + 1 < merged.length ? merged[r + 1] : null;
      if (prev && next && prev.q === next.q && next.i0 - prev.i1 <= maxGapFrames * 2 + 2) {
        // A-B-A：跳过短 B，下一轮把前后同音高合并
        continue;
      }
      if (prev) {
        // 并入前一段（延长前一段到本段结束）
        prev.i1 = Math.max(prev.i1, run.i1);
      } else if (next) {
        // 开头碎段：并入后一段（后一段起点提前）
        next.i0 = Math.min(next.i0, run.i0);
      }
      // 整首只有这一个碎段则丢弃
    }
    runs = out;
    if (!changed) break;
  }

  // 6) 输出音符（整数半音，水平音高条）
  const notes = [];
  for (const run of runs) {
    const dur = (run.i1 - run.i0) * hopMs;
    if (dur < minDurMs - 1e-6) continue;
    notes.push({
      startMs: start0 + run.i0 * hopMs,
      endMs: start0 + run.i1 * hopMs,
      f0: 440 * Math.pow(2, (run.q - 69) / 12),
      midi: run.q,
    });
  }
  return notes;
}

/**
 * 计算纵轴显示范围：覆盖所有音符 ±2 半音，至少 10 个半音，返回 {minMidi, maxMidi}（整数）。
 */
export function noteRange(notes, { pad = 2, minSpan = 10 } = {}) {
  if (!notes || !notes.length) return { minMidi: 48, maxMidi: 72 }; // C3..C5
  let lo = Infinity;
  let hi = -Infinity;
  for (const nt of notes) {
    lo = Math.min(lo, nt.midi);
    hi = Math.max(hi, nt.midi);
  }
  lo = Math.floor(lo) - pad;
  hi = Math.ceil(hi) + pad;
  const span = hi - lo;
  if (span < minSpan) {
    const extra = Math.ceil((minSpan - span) / 2);
    lo -= extra;
    hi += extra;
  }
  return { minMidi: lo, maxMidi: hi };
}

/** 时间 → 画布 X：playheadX 对应 nowSec，pxPerSec 为每秒像素。 */
export function timeToX(tSec, nowSec, playheadX, pxPerSec) {
  return playheadX + (tSec - nowSec) * pxPerSec;
}

/** midi → 画布 Y：maxMidi 在 topY，minMidi 在 bottomY，线性映射。 */
export function midiToY(midi, { minMidi, maxMidi, topY, bottomY }) {
  const span = maxMidi - minMidi || 1;
  const r = (midi - minMidi) / span;
  return bottomY - r * (bottomY - topY);
}

/**
 * 单帧判定着色：把麦克风音高与参考音高按阈值比较。
 * @returns {{cents:number, hit:boolean}|null}
 */
export function judgePitch(playerF0, refF0, thresholdCents = 100) {
  if (!(playerF0 > 0) || !(refF0 > 0)) return null;
  const cents = foldCents(1200 * Math.log2(playerF0 / refF0));
  return { cents, hit: Math.abs(cents) <= thresholdCents };
}
