// Sound: four PSG channels (two squares, wave, noise) plus two DMA sound FIFOs.
// Samples are produced at 32768 Hz (one every 512 CPU cycles).

const SAMPLE_CYCLES = 512;
const SAMPLE_RATE = 32768;
const DUTY = [0.125, 0.25, 0.5, 0.75];
const WAVE_VOL = [0, 1, 0.5, 0.25];

function squareHigh(p, inc, d) {
  if (inc >= 1) return d;
  const end = p + inc;
  let t = 0;
  if (p < d) t += Math.min(end, 1, d) - p;
  if (end > 1) t += Math.min(end - 1, d);
  return t / inc;
}

class Fifo {
  constructor() { this.data = new Int8Array(32); this.head = 0; this.count = 0; }
  reset() { this.head = 0; this.count = 0; }
  push(b) {
    if (this.count >= 32) return;
    this.data[(this.head + this.count) & 31] = b;
    this.count++;
  }
  pop() {
    if (!this.count) return null;
    const v = this.data[this.head];
    this.head = (this.head + 1) & 31;
    this.count--;
    return v;
  }
}

class Env {
  constructor() { this.reset(); }
  reset() { this.init = 0; this.dir = 0; this.step = 0; this.vol = 0; this.timer = 0; }
  load(reg) { this.init = (reg >> 12) & 15; this.dir = (reg >> 11) & 1; this.step = (reg >> 8) & 7; }
  trigger() { this.vol = this.init; this.timer = this.step; }
  clock() {
    if (!this.step) return;
    if (--this.timer <= 0) {
      this.timer = this.step;
      if (this.dir && this.vol < 15) this.vol++;
      else if (!this.dir && this.vol > 0) this.vol--;
    }
  }
  dac() { return this.init !== 0 || this.dir !== 0; }
}

export class APU {
  constructor(gba) {
    this.gba = gba;
    this.fifoA = new Fifo();
    this.fifoB = new Fifo();
    this.wave = new Uint8Array(32); // two banks of 16 bytes
    this.env = [new Env(), new Env(), null, new Env()];
    this.out = new Float32Array(16384 * 2);
    this.outLen = 0;
    this.reset();
  }

  reset() {
    this.lastTime = 0;
    this.fifoA.reset(); this.fifoB.reset();
    this.sampleA = 0; this.sampleB = 0;
    this.wave.fill(0);
    for (const e of this.env) if (e) e.reset();
    this.on = [false, false, false, false];
    this.len = [0, 0, 0, 0];
    this.lenEn = [false, false, false, false];
    this.freq = [0, 0, 0, 0];
    this.phase = [0, 0, 0, 0];
    this.duty = [0, 0];
    this.sweepTime = 0; this.sweepDir = 0; this.sweepShift = 0; this.sweepTimer = 0;
    this.sweepShadow = 0; this.sweepOn = false;
    this.lfsr = 0x7fff; this.noiseAcc = 0; this.noiseOut = 0;
    this.seqStep = 0; this.seqCountdown = 64;
    this.hpL = 0; this.hpR = 0; this.hpInL = 0; this.hpInR = 0;
    this.outLen = 0;
  }

  get io() { return this.gba.bus.io; }

  // --------------------------------------------------------- registers ---
  read16(off) {
    const io = this.io;
    switch (off) {
      case 0x60: return io[0x30] & 0x7f;
      case 0x62: return io[0x31] & 0xffc0;
      case 0x64: return io[0x32] & 0x4000;
      case 0x68: return io[0x34] & 0xffc0;
      case 0x6c: return io[0x36] & 0x4000;
      case 0x70: return io[0x38] & 0xe0;
      case 0x72: return io[0x39] & 0xe000;
      case 0x74: return io[0x3a] & 0x4000;
      case 0x78: return io[0x3c] & 0xff00;
      case 0x7c: return io[0x3e] & 0x40ff;
      case 0x80: return io[0x40] & 0xff77;
      case 0x82: return io[0x41] & 0x770f;
      case 0x84: return (io[0x42] & 0x80) | (this.on[0] ? 1 : 0) | (this.on[1] ? 2 : 0) | (this.on[2] ? 4 : 0) | (this.on[3] ? 8 : 0);
      case 0x88: return io[0x44];
      default:
        if (off >= 0x90 && off < 0xa0) {
          const bank = (io[0x38] & 0x40) ? 0 : 16;
          const i = bank + (off - 0x90);
          return this.wave[i] | (this.wave[i + 1] << 8);
        }
        return 0;
    }
  }

  write16(off, val) {
    this.update(this.gba.cpu.cycles);
    const io = this.io;
    const master = (io[0x42] & 0x80) !== 0;
    if (!master && off < 0x84 && off !== 0x82) return; // PSG registers locked while off
    io[off >> 1] = val;
    switch (off) {
      case 0x60:
        this.sweepShift = val & 7; this.sweepDir = (val >> 3) & 1; this.sweepTime = (val >> 4) & 7;
        break;
      case 0x62: case 0x68: {
        const ch = off === 0x62 ? 0 : 1;
        this.len[ch] = 64 - (val & 63);
        this.duty[ch] = (val >> 6) & 3;
        this.env[ch].load(val);
        if (!this.env[ch].dac()) this.on[ch] = false;
        break;
      }
      case 0x64: case 0x6c: {
        const ch = off === 0x64 ? 0 : 1;
        this.freq[ch] = val & 0x7ff;
        this.lenEn[ch] = (val & 0x4000) !== 0;
        if (val & 0x8000) {
          io[off >> 1] = val & 0x7fff;
          this.triggerSquare(ch);
        }
        break;
      }
      case 0x70:
        if (!(val & 0x80)) this.on[2] = false;
        break;
      case 0x72:
        this.len[2] = 256 - (val & 0xff);
        break;
      case 0x74:
        this.freq[2] = val & 0x7ff;
        this.lenEn[2] = (val & 0x4000) !== 0;
        if (val & 0x8000) {
          io[0x3a] = val & 0x7fff;
          if (io[0x38] & 0x80) {
            this.on[2] = true;
            if (!this.len[2]) this.len[2] = 256;
            this.phase[2] = 0;
          }
        }
        break;
      case 0x78:
        this.len[3] = 64 - (val & 63);
        this.env[3].load(val);
        if (!this.env[3].dac()) this.on[3] = false;
        break;
      case 0x7c:
        this.lenEn[3] = (val & 0x4000) !== 0;
        if (val & 0x8000) {
          io[0x3e] = val & 0x7fff;
          if (this.env[3].dac()) {
            this.on[3] = true;
            if (!this.len[3]) this.len[3] = 64;
            this.env[3].trigger();
            this.lfsr = (val & 8) ? 0x7f : 0x7fff;
            this.noiseAcc = 0;
          }
        }
        break;
      case 0x82:
        if (val & 0x800) this.fifoA.reset();
        if (val & 0x8000) this.fifoB.reset();
        io[0x41] = val & 0x770f;
        break;
      case 0x84:
        if (!(val & 0x80)) {
          for (let a = 0x30; a < 0x41; a++) io[a] = 0;
          this.on = [false, false, false, false];
          this.fifoA.reset(); this.fifoB.reset();
        }
        io[0x42] = val & 0x80;
        break;
      default:
        if (off >= 0x90 && off < 0xa0) {
          const bank = (io[0x38] & 0x40) ? 0 : 16;
          const i = bank + (off - 0x90);
          this.wave[i] = val & 0xff;
          this.wave[i + 1] = val >> 8;
        } else if (off === 0xa0 || off === 0xa2) {
          this.fifoA.push((val << 24) >> 24); this.fifoA.push((val << 16) >> 24);
        } else if (off === 0xa4 || off === 0xa6) {
          this.fifoB.push((val << 24) >> 24); this.fifoB.push((val << 16) >> 24);
        }
    }
  }

  write8(off, val) {
    if (off >= 0x90 && off < 0xa0) {
      this.update(this.gba.cpu.cycles);
      const bank = (this.io[0x38] & 0x40) ? 0 : 16;
      this.wave[bank + (off - 0x90)] = val;
      return;
    }
    if (off >= 0xa0 && off < 0xa8) {
      ((off < 0xa4) ? this.fifoA : this.fifoB).push((val << 24) >> 24);
      return;
    }
    const io = this.io;
    const shift = (off & 1) << 3;
    const old = io[off >> 1];
    this.write16(off & ~1, (old & ~(0xff << shift)) | (val << shift));
  }

  fifoWrite32(off, val) {
    const f = off === 0xa0 ? this.fifoA : this.fifoB;
    f.push((val << 24) >> 24);
    f.push((val << 16) >> 24);
    f.push((val << 8) >> 24);
    f.push(val >> 24);
  }

  triggerSquare(ch) {
    const env = this.env[ch];
    if (!env.dac()) return;
    this.on[ch] = true;
    if (!this.len[ch]) this.len[ch] = 64;
    env.trigger();
    if (ch === 0) {
      this.sweepShadow = this.freq[0];
      this.sweepTimer = this.sweepTime || 8;
      this.sweepOn = this.sweepTime !== 0 || this.sweepShift !== 0;
      if (this.sweepShift && this.sweepCalc() > 2047) this.on[0] = false;
    }
  }

  sweepCalc() {
    const d = this.sweepShadow >> this.sweepShift;
    return this.sweepDir ? this.sweepShadow - d : this.sweepShadow + d;
  }

  // Timer 0/1 overflow: feed the DMA sound channels.
  timerOverflow(t, time) {
    const io = this.io;
    if (!(io[0x42] & 0x80)) return;
    this.update(time);
    const cnt = io[0x41];
    if (((cnt >> 10) & 1) === t) {
      const v = this.fifoA.pop();
      if (v !== null) this.sampleA = v;
      if (this.fifoA.count <= 16) this.gba.dma.fifoRequest(0x040000a0);
    }
    if (((cnt >> 14) & 1) === t) {
      const v = this.fifoB.pop();
      if (v !== null) this.sampleB = v;
      if (this.fifoB.count <= 16) this.gba.dma.fifoRequest(0x040000a4);
    }
  }

  // ------------------------------------------------------------ synthesis -
  update(now) {
    while (this.lastTime + SAMPLE_CYCLES <= now) {
      this.lastTime += SAMPLE_CYCLES;
      this.sample();
    }
  }

  frameSequencer() {
    const step = this.seqStep;
    this.seqStep = (step + 1) & 7;
    if ((step & 1) === 0) {
      for (let ch = 0; ch < 4; ch++) {
        if (this.lenEn[ch] && this.len[ch] > 0) {
          if (--this.len[ch] === 0) this.on[ch] = false;
        }
      }
    }
    if ((step === 2 || step === 6) && this.sweepOn && this.on[0]) {
      if (--this.sweepTimer <= 0) {
        this.sweepTimer = this.sweepTime || 8;
        if (this.sweepTime) {
          const nf = this.sweepCalc();
          if (nf > 2047) this.on[0] = false;
          else if (this.sweepShift) {
            this.sweepShadow = nf;
            this.freq[0] = nf;
            if (this.sweepCalc() > 2047) this.on[0] = false;
          }
        }
      }
    }
    if (step === 7) {
      this.env[0].clock(); this.env[1].clock(); this.env[3].clock();
    }
  }

  sample() {
    if (--this.seqCountdown <= 0) {
      this.seqCountdown = 64;
      this.frameSequencer();
    }
    const io = this.io;
    if (!(io[0x42] & 0x80)) { this.push(0, 0); return; }

    const ch = [0, 0, 0, 0];
    // Squares
    for (let c = 0; c < 2; c++) {
      if (!this.on[c]) continue;
      const f = 131072 / (2048 - this.freq[c]);
      const inc = f / SAMPLE_RATE;
      const hi = squareHigh(this.phase[c], inc, DUTY[this.duty[c]]);
      ch[c] = this.env[c].vol * (2 * hi - 1);
      this.phase[c] = (this.phase[c] + inc) % 1;
    }
    // Wave
    if (this.on[2]) {
      const cntL = io[0x38], cntH = io[0x39];
      const dim64 = (cntL & 0x20) !== 0;
      const bank = (cntL & 0x40) ? 16 : 0;
      const n = dim64 ? 64 : 32;
      const rate = 2097152 / (2048 - this.freq[2]) / SAMPLE_RATE;
      const pos = Math.floor(this.phase[2]) % n;
      const byteIdx = dim64 ? ((bank + (pos >> 1)) & 31) : bank + (pos >> 1);
      const b = this.wave[byteIdx];
      const s = (pos & 1) ? b & 15 : b >> 4;
      const vol = (cntH & 0x8000) ? 0.75 : WAVE_VOL[(cntH >> 13) & 3];
      ch[2] = (2 * s - 15) * vol;
      this.phase[2] = (this.phase[2] + rate) % n;
    }
    // Noise
    if (this.on[3]) {
      const cnt = io[0x3e];
      const r = cnt & 7, s = (cnt >> 4) & 15;
      const f = (r ? 524288 / r : 1048576) / Math.pow(2, s + 1);
      this.noiseAcc += f / SAMPLE_RATE;
      let sum = 0, steps = 0;
      const narrow = (cnt & 8) !== 0;
      while (this.noiseAcc >= 1) {
        this.noiseAcc -= 1;
        const bit = (this.lfsr ^ (this.lfsr >> 1)) & 1;
        this.lfsr = (this.lfsr >> 1) | (bit << 14);
        if (narrow) this.lfsr = (this.lfsr & ~0x40) | (bit << 6);
        sum += (this.lfsr & 1) ? -1 : 1;
        steps++;
        if (steps > 64) { this.noiseAcc = 0; break; }
      }
      if (steps) this.noiseOut = sum / steps;
      ch[3] = this.env[3].vol * this.noiseOut;
    }

    const cntL = io[0x40], cntH = io[0x41];
    let l = 0, rr = 0;
    for (let c = 0; c < 4; c++) {
      if (cntL & (0x1000 << c)) l += ch[c];
      if (cntL & (0x100 << c)) rr += ch[c];
    }
    const psgScale = [0.25, 0.5, 1, 0][cntH & 3] / 4;
    l *= (1 + ((cntL >> 4) & 7)) * psgScale;
    rr *= (1 + (cntL & 7)) * psgScale;
    const a = this.sampleA * ((cntH & 4) ? 4 : 2);
    const b = this.sampleB * ((cntH & 8) ? 4 : 2);
    if (cntH & 0x200) l += a;
    if (cntH & 0x100) rr += a;
    if (cntH & 0x2000) l += b;
    if (cntH & 0x1000) rr += b;
    this.push(l / 512, rr / 512);
  }

  push(l, r) {
    // DC-blocking high-pass filter.
    const outL = l - this.hpInL + 0.996 * this.hpL;
    const outR = r - this.hpInR + 0.996 * this.hpR;
    this.hpInL = l; this.hpInR = r;
    this.hpL = outL; this.hpR = outR;
    if (this.outLen < this.out.length) {
      this.out[this.outLen++] = outL > 1 ? 1 : outL < -1 ? -1 : outL;
      this.out[this.outLen++] = outR > 1 ? 1 : outR < -1 ? -1 : outR;
    }
  }

  // Returns and clears the samples produced since the last call.
  drain() {
    const s = this.out.subarray(0, this.outLen);
    const copy = new Float32Array(s);
    this.outLen = 0;
    return copy;
  }
}

export { SAMPLE_RATE };
