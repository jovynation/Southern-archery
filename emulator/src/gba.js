// Top-level system: wires the components together, dispatches I/O registers
// and runs the event scheduler.

import { CPU } from './cpu.js';
import { Bus } from './bus.js';
import { PPU } from './ppu.js';
import { APU } from './apu.js';
import { DMA } from './dma.js';
import { Timers } from './timers.js';
import { Cart } from './cart.js';
import { HLE } from './hle.js';

export const CYCLES_PER_FRAME = 280896;
export const CLOCK = 16777216;

export const KEY = {
  A: 0, B: 1, SELECT: 2, START: 3, RIGHT: 4, LEFT: 5, UP: 6, DOWN: 7, R: 8, L: 9,
};

export class GBA {
  constructor() {
    this.log = null;
    this.cpu = new CPU(this);
    this.bus = new Bus(this);
    this.cpu.bus = this.bus;
    this.cart = new Cart(this);
    this.hle = new HLE(this);
    this.ppu = new PPU(this);
    this.apu = new APU(this);
    this.dma = new DMA(this);
    this.timers = new Timers(this);
    this.keys = 0x3ff; // active low
    this.IE = 0; this.IF = 0; this.IME = 0;
    this.frameDone = false;
    this.romLoaded = false;
    this.sioNext = Infinity;
  }

  loadROM(data) {
    this.bus.loadROM(data);
    this.cart.detect(data);
    this.romLoaded = true;
    this.reset();
  }

  reset() {
    this.bus.reset();
    this.cpu.reset();
    this.ppu.reset();
    this.apu.reset();
    this.dma.reset();
    this.timers.reset();
    this.cart.resetState();
    this.hle.waiting = false;
    this.IE = 0; this.IF = 0; this.IME = 0;
    this.sioNext = Infinity;
    const io = this.bus.io;
    io[0] = 0x0080;
    io[0x10] = 0x100; io[0x13] = 0x100; // BG2PA / BG2PD
    io[0x18] = 0x100; io[0x1b] = 0x100; // BG3PA / BG3PD
    io[0x44] = 0x200; // SOUNDBIAS
    io[0x134 >> 1] = 0x8000; // RCNT
    io[0x300 >> 1] = 1; // POSTFLG
  }

  // --------------------------------------------------------------- IRQs ---
  raiseIRQ(bits) {
    this.IF |= bits;
    this.updateIRQ();
  }

  updateIRQ() {
    const pending = (this.IE & this.IF & 0x3fff) !== 0;
    this.cpu.irqLine = pending && (this.IME & 1) === 1;
    if (pending && this.cpu.halted) this.cpu.halted = false;
  }

  writeIME(v) {
    this.IME = v & 1;
    this.updateIRQ();
  }

  halt() {
    if ((this.IE & this.IF & 0x3fff) === 0) {
      this.cpu.halted = true;
      this.cpu.target = this.cpu.cycles;
    }
  }

  reschedule(t) {
    if (t < this.cpu.target) this.cpu.target = t;
  }

  setKey(key, pressed) {
    if (pressed) this.keys &= ~(1 << key);
    else this.keys |= 1 << key;
    this.checkKeypadIRQ();
  }

  checkKeypadIRQ() {
    const cnt = this.bus.io[0x132 >> 1];
    if (!(cnt & 0x4000)) return;
    const mask = cnt & 0x3ff;
    const down = ~this.keys & 0x3ff;
    const hit = (cnt & 0x8000) ? (down & mask) === mask : (down & mask) !== 0;
    if (hit) this.raiseIRQ(0x1000);
  }

  // ------------------------------------------------------------ I/O read --
  ioRead16(off) {
    const io = this.bus.io;
    switch (off) {
      case 0x000: case 0x002: return io[off >> 1];
      case 0x004: return this.ppu.dispstat;
      case 0x006: return this.ppu.vcount;
      case 0x008: case 0x00a: case 0x00c: case 0x00e: return io[off >> 1];
      case 0x048: return io[0x24] & 0x3f3f;
      case 0x04a: return io[0x25] & 0x3f3f;
      case 0x050: return io[0x28] & 0x3fff;
      case 0x052: return io[0x29] & 0x1f1f;
      case 0x0ba: return this.dma.readCtrl(0);
      case 0x0c6: return this.dma.readCtrl(1);
      case 0x0d2: return this.dma.readCtrl(2);
      case 0x0de: return this.dma.readCtrl(3);
      case 0x0b8: case 0x0c4: case 0x0d0: case 0x0dc: return 0;
      case 0x100: this.cpu.volatileRead = true; return this.timers.read(0);
      case 0x104: this.cpu.volatileRead = true; return this.timers.read(1);
      case 0x108: this.cpu.volatileRead = true; return this.timers.read(2);
      case 0x10c: this.cpu.volatileRead = true; return this.timers.read(3);
      case 0x102: return this.timers.ctrl[0];
      case 0x106: return this.timers.ctrl[1];
      case 0x10a: return this.timers.ctrl[2];
      case 0x10e: return this.timers.ctrl[3];
      case 0x120: case 0x122: case 0x124: case 0x126: return io[off >> 1];
      case 0x128: return io[0x94];
      case 0x12a: return io[0x95];
      case 0x130: return this.keys;
      case 0x132: return io[0x99];
      case 0x134: return io[0x9a];
      case 0x200: return this.IE;
      case 0x202: return this.IF;
      case 0x204: return io[0x102];
      case 0x208: return this.IME;
      case 0x300: return io[0x180];
      default:
        if (off >= 0x060 && off < 0x0b0) return this.apu.read16(off);
        return 0;
    }
  }

  // ----------------------------------------------------------- I/O write --
  ioWrite16(off, val) {
    const io = this.bus.io;
    if (off >= 0x060 && off < 0x0b0) { this.apu.write16(off, val); return; }
    if (off >= 0x0b0 && off < 0x0e0) {
      io[off >> 1] = val;
      this.dma.write16(off - 0x0b0, val);
      return;
    }
    switch (off) {
      case 0x004: this.ppu.writeDispstat(val); io[2] = val; return;
      case 0x006: return;
      case 0x028: case 0x02a: case 0x02c: case 0x02e:
        io[off >> 1] = val; this.ppu.latchAffine(0); return;
      case 0x038: case 0x03a: case 0x03c: case 0x03e:
        io[off >> 1] = val; this.ppu.latchAffine(1); return;
      case 0x100: case 0x104: case 0x108: case 0x10c:
        io[off >> 1] = val; this.timers.writeReload((off - 0x100) >> 2, val); return;
      case 0x102: case 0x106: case 0x10a: case 0x10e:
        io[off >> 1] = val; this.timers.writeCtrl((off - 0x102) >> 2, val); return;
      case 0x128: this.writeSIOCNT(val); return;
      case 0x130: return;
      case 0x132: io[0x99] = val; this.checkKeypadIRQ(); return;
      case 0x200: this.IE = val & 0x3fff; this.updateIRQ(); return;
      case 0x202: this.IF &= ~val; this.updateIRQ(); return;
      case 0x204: io[0x102] = val & 0x5fff; this.bus.setWaitcnt(val); return;
      case 0x208: this.writeIME(val); return;
      case 0x300:
        io[0x180] = val & 0xff01;
        if (val & 0xff00) this.halt();
        return;
      default:
        io[off >> 1] = val;
    }
  }

  ioWrite8(off, val) {
    switch (off) {
      case 0x202: this.IF &= ~val; this.updateIRQ(); return;
      case 0x203: this.IF &= ~(val << 8); this.updateIRQ(); return;
      case 0x300: this.bus.io[0x180] = (this.bus.io[0x180] & 0xff00) | (val & 1); return;
      case 0x301: this.halt(); return;
      default: break;
    }
    if (off >= 0x060 && off < 0x0b0) { this.apu.write8(off, val); return; }
    const io = this.bus.io;
    const shift = (off & 1) << 3;
    let old;
    switch (off & ~1) {
      case 0x004: old = this.ppu.dispstat; break;
      case 0x0ba: old = this.dma.ch[0].ctrl; break;
      case 0x0c6: old = this.dma.ch[1].ctrl; break;
      case 0x0d2: old = this.dma.ch[2].ctrl; break;
      case 0x0de: old = this.dma.ch[3].ctrl; break;
      case 0x200: old = this.IE; break;
      case 0x208: old = this.IME; break;
      default: old = io[off >> 1];
    }
    this.ioWrite16(off & ~1, (old & ~(0xff << shift)) | (val << shift));
  }

  ioWrite32(off, val) {
    if (off === 0x0a0 || off === 0x0a4) { this.apu.fifoWrite32(off, val); return; }
    this.ioWrite16(off, val & 0xffff);
    this.ioWrite16(off + 2, val >>> 16);
  }

  // Serial port: with nothing connected, transfers complete immediately.
  writeSIOCNT(val) {
    const io = this.bus.io;
    io[0x94] = val;
    if ((val & 0x80) && (val & 1)) {
      this.sioNext = this.cpu.cycles + 512;
      this.reschedule(this.sioNext);
    }
  }

  serialComplete() {
    const io = this.bus.io;
    this.sioNext = Infinity;
    io[0x94] &= ~0x80;
    io[0x90] = 0xffff; io[0x91] = 0xffff; // SIOMULTI0/1 / SIODATA32
    io[0x92] = 0xffff; io[0x93] = 0xffff;
    if (io[0x94] & 0x4000) this.raiseIRQ(0x80);
  }

  // ----------------------------------------------------------- scheduler --
  runFrame() {
    const cpu = this.cpu, ppu = this.ppu, timers = this.timers;
    this.frameDone = false;
    let guard = 0;
    while (!this.frameDone) {
      let next = ppu.next;
      if (timers.nextEvent < next) next = timers.nextEvent;
      if (this.sioNext < next) next = this.sioNext;
      if (cpu.cycles < next) cpu.run(next);
      const now = cpu.cycles;
      if (now >= timers.nextEvent) timers.process(now);
      if (now >= this.sioNext) this.serialComplete();
      if (now >= ppu.next) ppu.event();
      if (++guard > 200000) break;
    }
    this.apu.update(cpu.cycles);
  }
}
