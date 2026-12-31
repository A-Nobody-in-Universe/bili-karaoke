import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hzToMidi,
  midiToNoteName,
  foldMidiToRef,
  segmentNotes,
  noteRange,
  timeToX,
  midiToY,
  judgePitch,
} from '../shared/ktv-scene.js';

function makeRef(f0, hopMs = 100, startMs = 0) {
  return { hopMs, startMs, f0 };
}

test('hzToMidi / midiToNoteName 基本换算', () => {
  assert.ok(Math.abs(hzToMidi(440) - 69) < 1e-9);
  assert.ok(Math.abs(hzToMidi(220) - 57) < 1e-9);
  assert.equal(midiToNoteName(69), 'A4');
  assert.equal(midiToNoteName(60), 'C4');
  assert.equal(midiToNoteName(72), 'C5');
});

test('foldMidiToRef：歌手音高折叠到参考八度', () => {
  assert.equal(foldMidiToRef(57, 69), 69); // A3 -> A4
  assert.equal(foldMidiToRef(69, 69), 69);
  assert.equal(foldMidiToRef(71, 69), 71); // B4 距 A4 更近，不折叠
  assert.equal(foldMidiToRef(84, 69), 72); // C6 -> C5（距 A4 3 个半音）
  assert.equal(foldMidiToRef(69, null), 69);
  assert.equal(foldMidiToRef(NaN, 69), null);
});

test('segmentNotes：按有声段与音高跳变切分音符', () => {
  const f0 = [
    ...Array(10).fill(440), // 0–1000ms A4
    ...Array(5).fill(0), // 间奏 500ms
    ...Array(10).fill(523.25), // 1500–2500ms C5
    ...Array(2).fill(0),
    ...Array(10).fill(440), // 2700–3700ms A4
  ];
  const notes = segmentNotes(makeRef(f0, 100));
  assert.equal(notes.length, 3);
  assert.ok(Math.abs(notes[0].startMs - 0) < 1e-6);
  assert.ok(Math.abs(notes[0].endMs - 1000) < 1e-6);
  assert.ok(Math.abs(notes[0].midi - 69) < 0.05);
  assert.ok(Math.abs(notes[0].f0 - 440) < 1);
  assert.ok(Math.abs(notes[1].startMs - 1500) < 1e-6);
  assert.ok(Math.abs(notes[1].endMs - 2500) < 1e-6);
  assert.ok(Math.abs(notes[1].midi - 72) < 0.05);
  assert.ok(Math.abs(notes[2].startMs - 2700) < 1e-6);
  assert.ok(Math.abs(notes[2].endMs - 3700) < 1e-6);
});

test('segmentNotes：音高渐变中段的相邻半音不会误拆成多个音（容差 1 半音内）', () => {
  const f0 = [
    ...Array(5).fill(440), // A4
    ...Array(5).fill(440 * Math.pow(2, 0.4 / 12)), // +40 音分，仍在 A4 容差内
  ];
  const notes = segmentNotes(makeRef(f0, 100));
  assert.equal(notes.length, 1);
  assert.ok(Math.abs(notes[0].endMs - 1000) < 1e-6);
});

test('segmentNotes：短间隔同音高合并、极短碎段丢弃', () => {
  // 间隔 100ms 的同音高两段合并
  const f0a = [
    ...Array(5).fill(440),
    ...Array(1).fill(0),
    ...Array(5).fill(440),
  ];
  const notesA = segmentNotes(makeRef(f0a, 100));
  assert.equal(notesA.length, 1);
  assert.ok(Math.abs(notesA[0].startMs - 0) < 1e-6);
  assert.ok(Math.abs(notesA[0].endMs - 1100) < 1e-6);

  // hopMs=20 时单帧 blip 只有 20ms，平滑后并入前一段（不产生独立碎条）
  const f0b = [...Array(50).fill(440), 523.25, ...Array(20).fill(0)];
  const notesB = segmentNotes(makeRef(f0b, 20));
  assert.equal(notesB.length, 1);
  assert.equal(notesB[0].midi, 69);
  assert.ok(Math.abs(notesB[0].endMs - 1020) < 1e-6, `endMs=${notesB[0].endMs}`);
});

test('segmentNotes：清理颤音抖动/短噪声/毛刺，输出整洁水平音符', () => {
  const hop = 20;
  const A = 440;
  const C = 523.25;
  const f0 = [];
  for (let i = 0; i < 40; i++) f0.push(A); // 0–800ms A4
  for (let i = 0; i < 4; i++) f0.push(C); // 80ms 的 C5 短噪声（4 帧 < minFrames）
  for (let i = 0; i < 10; i++) f0.push(A); // 200ms A4
  for (let i = 0; i < 20; i++) f0.push(i % 2 ? A * Math.pow(2, 1 / 12) : A); // 400ms 半音颤音
  for (let i = 0; i < 20; i++) f0.push(C); // 400ms C5
  const notes = segmentNotes({ f0, hopMs: hop, startMs: 0 });
  assert.ok(notes.length <= 2, `碎条未清理干净 notes=${notes.length}`);
  assert.equal(notes[0].midi, 69);
  assert.equal(notes[notes.length - 1].midi, 72);
  assert.ok(notes[notes.length - 1].endMs >= 1800, `endMs=${notes[notes.length - 1].endMs}`);
  for (const n of notes) {
    assert.equal(n.midi, Math.round(n.midi), '音高应量化到整数半音');
    assert.ok(n.endMs - n.startMs >= 100, `音符过短：${n.endMs - n.startMs}`);
  }
});

test('segmentNotes：纠正短时八度误判（A3 毛刺折回 A4，不产生低八度错条）', () => {
  const hop = 25;
  const f0 = [
    ...Array(10).fill(440), // A4 250ms
    ...Array(6).fill(220), // A3 150ms 八度误判（长于 minDur 若不算八度纠正会被单独成条）
    ...Array(10).fill(440), // A4 250ms
  ];
  const notes = segmentNotes({ f0, hopMs: hop, startMs: 0 });
  assert.equal(notes.length, 1, JSON.stringify(notes.map((n) => n.midi)));
  assert.equal(notes[0].midi, 69);
  assert.ok(Math.abs(notes[0].startMs - 0) < 1e-6);
  assert.ok(Math.abs(notes[0].endMs - 650) < 1e-6);
});

test('segmentNotes：空/全无声参考返回空数组', () => {
  assert.deepEqual(segmentNotes(null), []);
  assert.deepEqual(segmentNotes(makeRef([], 100)), []);
  assert.deepEqual(segmentNotes(makeRef(Array(10).fill(0), 100)), []);
});

test('noteRange：覆盖全部音符并留边、最小 10 个半音', () => {
  const r1 = noteRange([{ midi: 69 }]);
  assert.ok(r1.minMidi <= 67);
  assert.ok(r1.maxMidi >= 71);
  assert.ok(r1.maxMidi - r1.minMidi >= 10);
  const r2 = noteRange([{ midi: 57 }, { midi: 72 }]);
  assert.ok(r2.minMidi <= 55);
  assert.ok(r2.maxMidi >= 74);
  assert.deepEqual(noteRange([]), { minMidi: 48, maxMidi: 72 });
});

test('坐标换算：timeToX / midiToY', () => {
  assert.equal(timeToX(10, 10, 100, 50), 100);
  assert.equal(timeToX(11, 10, 100, 50), 150);
  assert.equal(timeToX(9, 10, 100, 50), 50);
  const r = { minMidi: 60, maxMidi: 72, topY: 10, bottomY: 130 };
  assert.equal(midiToY(72, r), 10);
  assert.equal(midiToY(60, r), 130);
  assert.ok(Math.abs(midiToY(66, r) - 70) < 1e-9);
});

test('judgePitch：阈值判定、八度折叠、无效输入', () => {
  assert.deepEqual(judgePitch(440, 440), { cents: 0, hit: true });
  const hi = judgePitch(440 * Math.pow(2, 150 / 1200), 440, 100);
  assert.ok(Math.abs(hi.cents - 150) < 0.5);
  assert.equal(hi.hit, false);
  assert.equal(judgePitch(440 * Math.pow(2, 150 / 1200), 440, 200).hit, true);
  const oct = judgePitch(220, 440, 100);
  assert.ok(Math.abs(oct.cents) < 1e-6);
  assert.equal(oct.hit, true);
  assert.equal(judgePitch(0, 440), null);
  assert.equal(judgePitch(440, 0), null);
});
