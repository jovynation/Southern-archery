// Audio output: a ring buffer of 32768 Hz stereo samples, resampled to the
// device rate in a ScriptProcessor callback. The read rate drifts by up to
// ±0.5% to keep the buffer near its target fill.

const SRC_RATE = 32768;

export class AudioOut {
  constructor() {
    this.ctx = null;
    this.size = 16384; // stereo frames (0.5 s)
    this.buf = new Float32Array(this.size * 2);
    this.w = 0;
    this.r = 0;
    this.volume = 0.8;
    this.muted = false;
  }

  get running() { return !!this.ctx && this.ctx.state === 'running'; }

  // Must be called from a user gesture the first time.
  init() {
    if (this.ctx) {
      if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { this.ctx = new AC({ latencyHint: 'interactive' }); } catch { this.ctx = new AC(); }
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this.applyVolume();
    this.node = this.ctx.createScriptProcessor(2048, 0, 2);
    this.node.onaudioprocess = (e) => this.fill(e);
    this.node.connect(this.gain);
    this.step = SRC_RATE / this.ctx.sampleRate;
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  }

  applyVolume() {
    if (this.gain) this.gain.gain.value = this.muted ? 0 : this.volume * this.volume;
  }

  setVolume(v) { this.volume = v; this.applyVolume(); }
  setMuted(m) { this.muted = m; this.applyVolume(); }

  clear() { this.r = this.w; }

  push(samples) {
    if (!this.ctx) return;
    const n = samples.length >> 1;
    const size = this.size, buf = this.buf;
    if (this.w - this.r + n > size - 64) this.r = this.w + n - (size >> 2);
    for (let i = 0; i < n; i++) {
      const o = (this.w % size) * 2;
      buf[o] = samples[i * 2];
      buf[o + 1] = samples[i * 2 + 1];
      this.w++;
    }
  }

  fill(e) {
    const L = e.outputBuffer.getChannelData(0);
    const R = e.outputBuffer.getChannelData(1);
    const n = L.length, size = this.size, buf = this.buf;
    const target = SRC_RATE * 0.08;
    let level = this.w - this.r;
    if (level > SRC_RATE * 0.3) { this.r = this.w - target; level = target; }
    const adj = Math.max(-0.005, Math.min(0.005, ((level - target) / target) * 0.005));
    const step = this.step * (1 + adj);
    for (let i = 0; i < n; i++) {
      if (this.w - this.r < 2) { L[i] = 0; R[i] = 0; continue; }
      const p = Math.floor(this.r), f = this.r - p;
      const a = (p % size) * 2, b = ((p + 1) % size) * 2;
      L[i] = buf[a] + (buf[b] - buf[a]) * f;
      R[i] = buf[a + 1] + (buf[b + 1] - buf[a + 1]) * f;
      this.r += step;
    }
  }
}
