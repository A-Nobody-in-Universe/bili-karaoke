import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REF_DEFAULT_THRESHOLD_CENTS,
  REF_STRICT_THRESHOLD_CENTS,
  foldCents,
  parseReference,
  refF0At,
  refVoicedRatio,
  RefScoreTracker,
} from '../shared/ref-score.js';

function makeRef(f0Values, hopMs = 100, startMs = 0) {
  return parseReference({
    version: 1,
    title: 't',
    duration: (f0Values.length * hopMs) / 1000,
    startMs,
    hopMs,
    f0: f0Values,
  });
}

test('foldCents：八度折叠到 [-600, 600)', () => {
  assert.equal(foldCents(0), 0);
  assert.ok(Math.abs(foldCents(1200)) < 1e-9);
  assert.ok(Math.abs(foldCents(-1200)) < 1e-9);
  assert.equal(foldCents(700), -500);
  assert.equal(foldCents(-700), 500);
  assert.equal(foldCents(600), -600);
});

test('parseReference：校验版本/曲线/浮点数组，0 视为无声', () => {
  assert.throws(() => parseReference(null));
  assert.throws(() => parseReference({ version: 2, hopMs: 20, f0: [440] }));
  assert.throws(() => parseReference({ version: 1, hopMs: 0, f0: [440] }));
  assert.throws(() => parseReference({ version: 1, hopMs: 20, f0: [] }));
  const ref = parseReference({ version: 1, hopMs: 23.22, startMs: 5, f0: [440.5, 0, null, -3, 220] });
  assert.ok(ref.f0 instanceof Float32Array);
  assert.deepEqual([...ref.f0], [440.5, 0, 0, 0, 220]);
  assert.equal(ref.hopMs, 23.22);
  assert.equal(ref.startMs, 5);
  assert.ok(Math.abs(refVoicedRatio(ref) - 0.4) < 1e-9);
  // 已存储的 Float32Array 也能重新解析
  const again = parseReference(ref);
  assert.equal(again.f0.length, 5);
  assert.equal(again.f0[0], ref.f0[0]);
});

test('refF0At：最近帧、间奏返回 null、越界 null', () => {
  // 每帧 100ms：[0] 无声, [1] 220, [2] 440, [3] 440, [4] 无声
  const ref = makeRef([0, 220, 440, 440, 0], 100);
  assert.equal(refF0At(ref, -0.1), null);
  assert.equal(refF0At(ref, 5), null);
  assert.equal(refF0At(ref, 0.0), null);
  assert.equal(refF0At(ref, 0.06).f0, 220); // 0.06/0.1=0.6 四舍五入到帧 1
  assert.equal(refF0At(ref, 0.1).f0, 220);
  assert.equal(refF0At(ref, 0.2).f0, 440);
  assert.equal(refF0At(ref, 0.29).f0, 440);
  assert.equal(refF0At(ref, 0.44), null); // 最近帧 4 无声
  assert.equal(refF0At(ref, 0.8), null);
});

test('参考评分：完全跟唱 => 命中/覆盖/稳定 100，总分 100，S', () => {
  const ref = makeRef(Array.from({ length: 20 }, () => 440), 100);
  const t = new RefScoreTracker({ ref });
  for (let i = 0; i < 20; i++) t.addFrame(i * 0.1, true, 441);
  const s = t.snapshot();
  assert.equal(s.mode, 'ref');
  assert.equal(s.frames, 20);
  assert.equal(s.voicedFrames, 20);
  assert.ok(Math.abs(s.accuracy - 100) < 0.01, `accuracy=${s.accuracy}`);
  assert.ok(Math.abs(s.coverage - 100) < 0.01, `coverage=${s.coverage}`);
  assert.ok(Math.abs(s.stability - 100) < 0.01, `stability=${s.stability}`);
  assert.ok(Math.abs(s.total - 100) < 0.01, `total=${s.total}`);
  assert.equal(s.grade, 'S');
  assert.equal(s.hasScore, true);
  assert.ok(Math.abs(s.meanCents) < 5, `meanCents=${s.meanCents}`);
  assert.equal(s.last.hit, true);
});

test('参考评分：整体低八度演唱仍算命中（八度折叠）', () => {
  const ref = makeRef(Array.from({ length: 12 }, () => 440), 100);
  const t = new RefScoreTracker({ ref });
  for (let i = 0; i < 12; i++) t.addFrame(i * 0.1, true, 220);
  const s = t.snapshot();
  assert.ok(Math.abs(s.accuracy - 100) < 0.01, `accuracy=${s.accuracy}`);
  assert.ok(Math.abs(s.last.cents) < 0.01, `cents=${s.last.cents}`);
});

test('参考评分：阈值 ±100 / ±50 可切换（60 音分偏差）', () => {
  const ref = makeRef(Array.from({ length: 12 }, () => 440), 100);
  const flat = new RefScoreTracker({ ref, thresholdCents: REF_DEFAULT_THRESHOLD_CENTS });
  for (let i = 0; i < 12; i++) flat.addFrame(i * 0.1, true, 440 * Math.pow(2, 60 / 1200));
  assert.ok(Math.abs(flat.snapshot().accuracy - 100) < 0.01);
  const strict = new RefScoreTracker({ ref, thresholdCents: REF_STRICT_THRESHOLD_CENTS });
  for (let i = 0; i < 12; i++) strict.addFrame(i * 0.1, true, 440 * Math.pow(2, 60 / 1200));
  const st = strict.snapshot();
  assert.equal(st.hits, 0);
  assert.ok(Math.abs(st.accuracy) < 0.01);
  assert.equal(st.last.hit, false);
  assert.ok(Math.abs(st.last.cents - 60) < 0.5, `cents=${st.last.cents}`);
});

test('参考评分：半唱半停 => 命中 50%、覆盖 50%、稳定 100%、总分 57.5 (C)', () => {
  const ref = makeRef(Array.from({ length: 20 }, () => 440), 100);
  const t = new RefScoreTracker({ ref });
  for (let i = 0; i < 20; i++) t.addFrame(i * 0.1, i < 10, i < 10 ? 440 : 0);
  const s = t.snapshot();
  assert.equal(s.frames, 20);
  assert.equal(s.voicedFrames, 10);
  assert.ok(Math.abs(s.accuracy - 50) < 0.01, `accuracy=${s.accuracy}`);
  assert.ok(Math.abs(s.coverage - 50) < 0.01, `coverage=${s.coverage}`);
  assert.ok(Math.abs(s.stability - 100) < 0.01, `stability=${s.stability}`);
  assert.ok(Math.abs(s.total - 57.5) < 0.01, `total=${s.total}`);
  assert.equal(s.grade, 'C');
});

test('参考评分：间奏（参考无声）不计入；vt 为空/越界不计', () => {
  // 10 帧 440、10 帧间奏、10 帧 440
  const ref = makeRef([...Array(10).fill(440), ...Array(10).fill(0), ...Array(10).fill(440)], 100);
  const t = new RefScoreTracker({ ref });
  for (let i = 0; i < 30; i++) {
    const vt = i < 10 ? i * 0.1 : i < 20 ? i * 0.1 : (i - 20) * 0.1 + 2.0;
    t.addFrame(vt, true, 440);
  }
  const s = t.snapshot();
  assert.equal(s.frames, 20, '间奏帧被忽略');
  assert.equal(s.voicedFrames, 20);
  assert.ok(Math.abs(s.accuracy - 100) < 0.01);
  const t2 = new RefScoreTracker({ ref });
  t2.addFrame(null, true, 440);
  t2.addFrame(undefined, true, 440);
  t2.addFrame(99, true, 440);
  assert.equal(t2.snapshot().frames, 0);
  assert.equal(t2.snapshot().hasScore, false);
});

test('参考评分：不足 10 帧不出分；关闭评分不计帧；reset 清空', () => {
  const ref = makeRef(Array.from({ length: 20 }, () => 440), 100);
  const t = new RefScoreTracker({ ref });
  for (let i = 0; i < 9; i++) t.addFrame(i * 0.1, true, 440);
  assert.equal(t.snapshot().hasScore, false);
  t.scoring = false;
  for (let i = 9; i < 20; i++) t.addFrame(i * 0.1, true, 440);
  assert.equal(t.snapshot().frames, 9);
  t.scoring = true;
  t.reset();
  assert.equal(t.snapshot().frames, 0);
  assert.equal(t.snapshot().last, null);
});

test('参考评分：偏差超过 ±100 音分不计命中（+150 音分）', () => {
  const ref = makeRef(Array.from({ length: 12 }, () => 440), 100);
  const t = new RefScoreTracker({ ref });
  for (let i = 0; i < 12; i++) t.addFrame(i * 0.1, true, 440 * Math.pow(2, 150 / 1200));
  const s = t.snapshot();
  assert.equal(s.hits, 0);
  assert.ok(Math.abs(s.accuracy) < 0.01);
  assert.ok(Math.abs(s.coverage - 100) < 0.01);
  assert.ok(Math.abs(s.total - 0.25 * 100 + 0.15 * 100) < 0.01 || Math.abs(s.total - 40) < 0.01, `total=${s.total}`);
});
