// AudioWorklet：
// 1) mic-tap：后台分析/录音用。把麦克风原始输入按 1024 帧切块零拷贝转出（不修改采样）。
// 2) monitor-gate：外放监听专用。90Hz 高通 + 自适应噪声门（跟随环境底噪自动抬高/降低门限，快开慢关），
//    只作用于外放支路，不影响分析/录音。
class MicTapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Float32Array(1024);
    this._n = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch) return true;
    let offset = 0;
    while (offset < ch.length) {
      const take = Math.min(ch.length - offset, 1024 - this._n);
      this._buf.set(ch.subarray(offset, offset + take), this._n);
      this._n += take;
      offset += take;
      if (this._n === 1024) {
        this.port.postMessage(this._buf, [this._buf.buffer]);
        this._buf = new Float32Array(1024);
        this._n = 0;
      }
    }
    return true;
  }
}

class MonitorGateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._hpPrevIn = 0;
    this._hpPrevOut = 0;
    const rc = 1 / (2 * Math.PI * 90);
    this._hpA = rc / (rc + 1 / sampleRate);
    this._env = 0;
    this._gate = 0;
    this._noise = 0.0015; // 自适应底噪估计（幅度）
    this._hold = 0; // 关门后保持开启的采样数，避免吞掉字尾/余音
  }

  process(inputs, outputs) {
    const ch = inputs[0] && inputs[0][0];
    const out = outputs[0];
    if (!ch || !out || !out[0]) return true;
    const len = Math.min(out[0].length, ch.length);
    const mono = new Float32Array(len);
    const holdSamples = Math.round(sampleRate * 0.16);
    for (let i = 0; i < len; i++) {
      const x = ch[i];
      const hp = this._hpA * (this._hpPrevOut + x - this._hpPrevIn);
      this._hpPrevIn = x;
      this._hpPrevOut = hp;
      const abs = hp < 0 ? -hp : hp;
      // 包络：快攻慢放
      this._env = abs > this._env ? abs : this._env + (abs - this._env) * 0.0008;
      // 门关闭时缓慢跟踪底噪（限制范围避免被突发声带飞）
      if (this._gate < 0.05) {
        const capped = Math.min(this._env, 0.06);
        this._noise += (capped - this._noise) * 0.00002;
        if (this._noise < 0.0005) this._noise = 0.0005;
      }
      // 迟滞门限（保守设置，避免把轻声/字尾削掉）
      const openTh = Math.max(0.004, this._noise * 1.9);
      const closeTh = Math.max(0.002, this._noise * 1.25);
      if (abs > closeTh) this._hold = holdSamples;
      else if (this._hold > 0) this._hold -= 1;
      const target = this._env > openTh || this._hold > 0 ? 1 : 0;
      const coeff = target > this._gate ? 0.04 : 0.00025; // 开门快、关门慢（约 90ms 时间常数）
      this._gate += (target - this._gate) * coeff;
      mono[i] = hp * this._gate;
    }
    for (let c = 0; c < out.length; c++) {
      out[c].set(mono.subarray(0, Math.min(len, out[c].length)));
    }
    return true;
  }
}

registerProcessor('mic-tap', MicTapProcessor);
registerProcessor('monitor-gate', MonitorGateProcessor);
