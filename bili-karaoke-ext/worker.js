// 分析 Worker：电平平滑、YIN 音高、评分状态机（无参考 / 参考模式）。
import {
  computeLevelDb,
  pitchYin,
  ScoreTracker,
  ANALYSIS_WIN,
  ANALYSIS_HOP,
  VOICE_GATE_DB,
  VOICED_CLARITY,
} from './shared/audio-core.js';
import { RefScoreTracker, REF_DEFAULT_THRESHOLD_CENTS } from './shared/ref-score.js';

let sr = 44100;
let scoring = true;
let tracker = new ScoreTracker({ scoring });
let refTracker = new RefScoreTracker({ scoring, thresholdCents: REF_DEFAULT_THRESHOLD_CENTS });
let activeRef = null;
let buf = new Float32Array(0);
let levelDb = -90;
let peakDb = -90;
let pitch = { f0: null, clarity: 0, voiced: false };
let pendingFrames = [];

function currentScore() {
  if (!scoring) return null;
  return activeRef ? refTracker.snapshot() : tracker.snapshot();
}

function snapshotUpdate() {
  return {
    type: 'update',
    mode: activeRef ? 'ref' : 'plain',
    levelDb,
    peakDb,
    pitch,
    score: currentScore(),
    ref: activeRef && scoring ? refTracker.last : null,
    frames: [],
  };
}

function processBlock(block, vtSec) {
  const { rmsDb, peakDb: pk } = computeLevelDb(block);
  // 电平：快攻慢放；峰值缓慢回落
  levelDb = rmsDb > levelDb ? rmsDb : Math.max(rmsDb, levelDb - 1.8);
  peakDb = pk >= peakDb ? pk : Math.max(pk, peakDb - 0.9);

  const merged = new Float32Array(buf.length + block.length);
  merged.set(buf, 0);
  merged.set(block, buf.length);
  buf = merged;

  while (buf.length >= ANALYSIS_WIN) {
    const frame = buf.subarray(buf.length - ANALYSIS_WIN);
    buf = buf.slice(buf.length - ANALYSIS_HOP);
    const frameLevel = computeLevelDb(frame).rmsDb;
    const { f0, clarity } = pitchYin(frame, sr);
    const voiced = f0 !== null && clarity >= VOICED_CLARITY && frameLevel >= VOICE_GATE_DB;
    pitch = { f0: voiced ? f0 : null, clarity, voiced };
    if (activeRef) {
      refTracker.addFrame(vtSec, voiced, voiced ? f0 : 0);
      const last = refTracker.last;
      if (scoring && last && last.index !== undefined) {
        pendingFrames.push({ i: last.index, f0: voiced ? f0 : 0, hit: !!last.hit, cents: last.cents });
      }
    } else {
      tracker.addFrame(voiced, f0);
    }
  }
  const msg = snapshotUpdate();
  if (pendingFrames.length) {
    msg.frames = pendingFrames;
    pendingFrames = [];
  }
  self.postMessage(msg);
}

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m) return;
  if (m.type === 'init') {
    sr = m.sr || 44100;
    tracker = new ScoreTracker({ scoring });
    refTracker = new RefScoreTracker({ scoring, thresholdCents: refTracker.thresholdCents, ref: activeRef });
    buf = new Float32Array(0);
    levelDb = -90;
    peakDb = -90;
    pitch = { f0: null, clarity: 0, voiced: false };
    self.postMessage(snapshotUpdate());
  } else if (m.type === 'block') {
    processBlock(m.samples, m.vt);
  } else if (m.type === 'playing') {
    tracker.setPlaying(m.playing);
  } else if (m.type === 'scoring') {
    scoring = !!m.scoring;
    tracker.scoring = scoring;
    refTracker.scoring = scoring;
    self.postMessage(snapshotUpdate());
  } else if (m.type === 'resetScore') {
    tracker.reset();
    refTracker.reset();
    self.postMessage(snapshotUpdate());
  } else if (m.type === 'setRef') {
    activeRef = m.ref || null;
    tracker.reset();
    refTracker.setRef(activeRef);
    self.postMessage(snapshotUpdate());
  } else if (m.type === 'threshold') {
    refTracker.setThreshold(m.cents);
    self.postMessage(snapshotUpdate());
  }
};
