// Four 16-bit timers with prescalers, cascade (count-up) and IRQs.
// Counters are computed lazily from the time they were started.

const SHIFT = [0, 6, 8, 10];

export class Timers {
  constructor(gba) {
    this.gba = gba;
    this.reload = new Uint16Array(4);
    this.ctrl = new Uint16Array(4);
    this.counter = new Float64Array(4);
    this.start = new Float64Array(4);
    this.next = new Float64Array(4);
    this.reset();
  }

  reset() {
    this.reload.fill(0); this.ctrl.fill(0); this.counter.fill(0); this.start.fill(0);
    this.next.fill(Infinity);
    this.nextEvent = Infinity;
  }

  free(i) {
    const c = this.ctrl[i];
    return (c & 0x80) !== 0 && !(i > 0 && (c & 4));
  }

  read(i) {
    if (this.free(i)) {
      const p = 1 << SHIFT[this.ctrl[i] & 3];
      const v = this.counter[i] + Math.floor((this.gba.cpu.cycles - this.start[i]) / p);
      return v > 0xffff ? 0xffff : v;
    }
    return this.counter[i] & 0xffff;
  }

  writeReload(i, v) { this.reload[i] = v; }

  writeCtrl(i, v) {
    const now = this.gba.cpu.cycles;
    const old = this.ctrl[i];
    const wasFree = this.free(i);
    if (wasFree) this.counter[i] = this.read(i);
    const startNow = !(old & 0x80) && (v & 0x80);
    const sameTiming = wasFree && (old & 0x87) === (v & 0x87);
    this.ctrl[i] = v & 0xc7;
    if (startNow) this.counter[i] = this.reload[i];
    if (!sameTiming || startNow) {
      this.start[i] = now;
    } else {
      // Keep prescaler phase: re-derive start so that counter matches.
      const p = 1 << SHIFT[v & 3];
      this.start[i] = now - ((now - this.start[i]) % p);
    }
    this.schedule(i);
  }

  schedule(i) {
    if (this.free(i)) {
      const p = 1 << SHIFT[this.ctrl[i] & 3];
      this.next[i] = this.start[i] + (0x10000 - this.counter[i]) * p;
    } else {
      this.next[i] = Infinity;
    }
    this.updateNext();
  }

  updateNext() {
    const n = this.next;
    this.nextEvent = Math.min(n[0], n[1], n[2], n[3]);
    this.gba.reschedule(this.nextEvent);
  }

  process(now) {
    for (;;) {
      let idx = -1, t = Infinity;
      for (let k = 0; k < 4; k++) if (this.next[k] < t) { t = this.next[k]; idx = k; }
      if (idx < 0 || t > now) break;
      this.overflow(idx, t);
    }
    const n = this.next;
    this.nextEvent = Math.min(n[0], n[1], n[2], n[3]);
  }

  overflow(i, t) {
    const c = this.ctrl[i];
    this.counter[i] = this.reload[i];
    this.start[i] = t;
    if (this.free(i)) {
      this.next[i] = t + (0x10000 - this.reload[i]) * (1 << SHIFT[c & 3]);
    }
    if (c & 0x40) this.gba.raiseIRQ(8 << i);
    if (i < 2) this.gba.apu.timerOverflow(i, t);
    if (i < 3) {
      const n = i + 1;
      if ((this.ctrl[n] & 0x84) === 0x84) {
        this.counter[n]++;
        if (this.counter[n] > 0xffff) this.overflow(n, t);
      }
    }
  }
}
