import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeLevelDb,
  hzToNote,
  pitchYin,
  ScoreTracker,
  dbToPercent,
  floatChunksToWav,
  SAMPLE_RATE,
  ANALYSIS_WIN,
} from '../shared/audio-core.js';

const SR = SAMPLE_RATE;

function sine(freq, amp = 0.5, n = ANALYSIS_WIN, sr = SR, phase = 0) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin(2 * Math.PI * freq * (i / sr) + phase);
  return a;
}

test('YIN 识别 440Hz（叠加二次谐波）为 A4 附近', () => {
  const frame = new Float32Array(ANALYSIS_WIN);
  for (let i = 0; i < ANALYSIS_WIN; i++) {
    const t = i / SR;
    frame[i] = 0.5 * Math.sin(2 * Math.PI * 440 * t) + 0.2 * Math.sin(2 * Math.PI * 880 * t + 0.3);
  }
  const { f0, clarity } = pitchYin(frame, SR);
  assert.ok(f0 !== null, 'f0 should not be null');
  assert.ok(Math.abs(f0 - 440) <= 3, `f0=${f0}`);
  assert.ok(clarity >= 0.5, `clarity=${clarity}`);
  assert.equal(hzToNote(f0), 'A4');
});

test('YIN 识别 220Hz 低音（男声区）', () => {
  const { f0 } = pitchYin(sine(220, 0.4), SR);
  assert.ok(f0 !== null && Math.abs(f0 - 220) <= 2, `f0=${f0}`);
  assert.equal(hzToNote(f0), 'A3');
});

test('静音返回 null；噪声有电平但不是周期音', () => {
  const silence = new Float32Array(ANALYSIS_WIN);
  assert.equal(pitchYin(silence, SR).f0, null);
  let seed = 7;
  const noise = new Float32Array(ANALYSIS_WIN).map(() => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return ((seed / 0x7fffffff) * 2 - 1) * 0.01;
  });
  const { rmsDb, peakDb } = computeLevelDb(noise);
  assert.ok(rmsDb > -50 && rmsDb < -30, `rmsDb=${rmsDb}`);
  assert.ok(peakDb > rmsDb, `peakDb=${peakDb}`);
});

test('电平公式：幅度 0.5 正弦 RMS≈-9.03dBFS，峰值≈-6.02dBFS', () => {
  const { rmsDb, peakDb } = computeLevelDb(sine(440, 0.5, 4096));
  assert.ok(Math.abs(rmsDb - -9.03) <= 0.5, `rmsDb=${rmsDb}`);
  assert.ok(Math.abs(peakDb - -6.02) <= 0.5, `peakDb=${peakDb}`);
});

test('dB 映射到 0..100 并钳制', () => {
  assert.equal(dbToPercent(-60), 0);
  assert.equal(dbToPercent(0), 100);
  assert.equal(dbToPercent(-30), 50);
  assert.equal(dbToPercent(-90), 0);
  assert.equal(dbToPercent(5), 100);
});

test('评分口径：10 帧有声 + 10 帧静音 => 覆盖 50%、稳定 100%、总分 70、B', () => {
  const t = new ScoreTracker();
  t.setPlaying(true);
  for (let i = 0; i < 10; i++) t.addFrame(true, 440);
  for (let i = 0; i < 10; i++) t.addFrame(false, null);
  const s = t.snapshot();
  assert.ok(Math.abs(s.coverage - 50) < 0.01, `coverage=${s.coverage}`);
  assert.ok(Math.abs(s.stability - 100) < 0.01, `stability=${s.stability}`);
  assert.ok(Math.abs(s.total - 70) < 0.01, `total=${s.total}`);
  assert.equal(s.grade, 'B');
  assert.equal(s.hasScore, true);
});

test('评分只在播放时累计，暂停帧不计；未播放时重置', () => {
  const t = new ScoreTracker();
  for (let i = 0; i < 20; i++) t.addFrame(true, 440);
  assert.equal(t.snapshot().frames, 0, 'paused: no frames counted');
  t.setPlaying(true);
  for (let i = 0; i < 5; i++) t.addFrame(true, 440);
  assert.equal(t.snapshot().frames, 5);
  t.setPlaying(false);
  for (let i = 0; i < 10; i++) t.addFrame(true, 440);
  assert.equal(t.snapshot().frames, 5, 'still 5 after pause');
  t.reset();
  assert.equal(t.snapshot().frames, 0);
});

test('评分：音高跳变超过 ±100 音分不计入稳定', () => {
  const t = new ScoreTracker();
  t.setPlaying(true);
  // 第 1 帧建立基准，随后 4 帧同音高稳定，第 6 帧跳到 +300 音分不稳定
  for (let i = 0; i < 5; i++) t.addFrame(true, 440);
  const jump = 440 * Math.pow(2, 300 / 1200); // 约 523Hz
  t.addFrame(true, jump);
  const s = t.snapshot();
  assert.equal(s.voicedFrames, 6);
  // 稳定帧数：5 帧稳定 + 第 6 帧不稳定 = 5
  assert.ok(Math.abs(s.stability - (5 / 6) * 100) < 0.01, `stability=${s.stability}`);
});

test('floatChunksToWav：44 字节 RIFF 头 + 16-bit 单声道采样', () => {
  const c1 = new Float32Array([0.5, -0.5]);
  const c2 = new Float32Array([1.5, -1.5, 0]);
  const buf = floatChunksToWav([c1, c2], SR);
  const view = new DataView(buf);
  const str = (off, n) => String.fromCharCode(...new Uint8Array(buf, off, n));
  assert.equal(buf.byteLength, 44 + 5 * 2);
  assert.equal(str(0, 4), 'RIFF');
  assert.equal(str(8, 4), 'WAVE');
  assert.equal(str(12, 4), 'fmt ');
  assert.equal(str(36, 4), 'data');
  assert.equal(view.getUint32(4, true), 36 + 10);
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), SR);
  assert.equal(view.getUint32(28, true), SR * 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 10);
  assert.equal(view.getInt16(44, true), Math.round(0.5 * 32767));
  assert.equal(view.getInt16(46, true), Math.round(-0.5 * 32767));
  assert.equal(view.getInt16(48, true), 32767, 'clamp +1.5');
  assert.equal(view.getInt16(50, true), -32767, 'clamp -1.5');
  assert.equal(view.getInt16(52, true), 0);
});
