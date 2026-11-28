// Four DMA channels: immediate, VBlank, HBlank and special (sound FIFO) timing.

const SRC_MASK = [0x07ffffff, 0x0fffffff, 0x0fffffff, 0x0fffffff];
const DST_MASK = [0x07ffffff, 0x07ffffff, 0x07ffffff, 0x0fffffff];

export class DMA {
  constructor(gba) {
    this.gba = gba;
    this.ch = [];
    for (let i = 0; i < 4; i++) {
      this.ch.push({ sad: 0, dad: 0, cnt: 0, ctrl: 0, src: 0, dst: 0, count: 0 });
    }
    this.active = false;
  }

  reset() {
    for (const c of this.ch) { c.sad = c.dad = c.cnt = c.ctrl = c.src = c.dst = c.count = 0; }
  }

  // off: register offset from 0x0B0.
  write16(off, val) {
    const i = (off / 12) | 0, r = off % 12;
    const c = this.ch[i];
    switch (r) {
      case 0: c.sad = ((c.sad & 0xffff0000) | val) >>> 0; break;
      case 2: c.sad = ((c.sad & 0xffff) | (val << 16)) >>> 0; break;
      case 4: c.dad = ((c.dad & 0xffff0000) | val) >>> 0; break;
      case 6: c.dad = ((c.dad & 0xffff) | (val << 16)) >>> 0; break;
      case 8: c.cnt = val; break;
      default: this.writeCtrl(i, val); break;
    }
  }

  readCtrl(i) { return this.ch[i].ctrl; }

  writeCtrl(i, val) {
    const c = this.ch[i];
    const was = c.ctrl & 0x8000;
    c.ctrl = val & (i === 3 ? 0xffe0 : 0xf7e0);
    if (!was && (val & 0x8000)) {
      c.src = (c.sad & SRC_MASK[i]) >>> 0;
      c.dst = (c.dad & DST_MASK[i]) >>> 0;
      c.count = this.countFor(i);
      if (((val >> 12) & 3) === 0) this.transfer(i);
    }
  }

  countFor(i) {
    const n = this.ch[i].cnt & (i === 3 ? 0xffff : 0x3fff);
    return n || (i === 3 ? 0x10000 : 0x4000);
  }

  trigger(timing) {
    for (let i = 0; i < 4; i++) {
      const c = this.ch[i];
      if ((c.ctrl & 0x8000) && ((c.ctrl >> 12) & 3) === timing) this.transfer(i);
    }
  }

  fifoRequest(addr) {
    for (let i = 1; i <= 2; i++) {
      const c = this.ch[i];
      if ((c.ctrl & 0x8000) && ((c.ctrl >> 12) & 3) === 3 && c.dad === addr) this.transferFifo(i);
    }
  }

  transfer(i) {
    const c = this.ch[i], ctrl = c.ctrl, bus = this.gba.bus;
    const word = ctrl & 0x400;
    const unit = word ? 4 : 2;
    const dstCtrl = (ctrl >> 5) & 3, srcCtrl = (ctrl >> 7) & 3;
    const dInc = (dstCtrl === 0 || dstCtrl === 3) ? unit : dstCtrl === 1 ? -unit : 0;
    let sInc = srcCtrl === 0 || srcCtrl === 3 ? unit : srcCtrl === 1 ? -unit : 0;
    let src = c.src, dst = c.dst;
    if (src >= 0x08000000 && src < 0x0e000000) sInc = unit; // cartridge ROM always increments
    const n = c.count;
    this.gba.cpu.cycles += 2;
    if (word) {
      for (let k = 0; k < n; k++) {
        bus.write32(dst & ~3, bus.read32(src & ~3));
        src += sInc; dst += dInc;
      }
    } else {
      for (let k = 0; k < n; k++) {
        bus.write16(dst & ~1, bus.read16(src & ~1));
        src += sInc; dst += dInc;
      }
    }
    c.src = src >>> 0;
    c.dst = dst >>> 0;
    if (ctrl & 0x4000) this.gba.raiseIRQ(0x100 << i);
    const timing = (ctrl >> 12) & 3;
    if ((ctrl & 0x200) && timing !== 0) {
      c.count = this.countFor(i);
      if (dstCtrl === 3) c.dst = (c.dad & DST_MASK[i]) >>> 0;
    } else {
      c.ctrl &= ~0x8000;
    }
  }

  transferFifo(i) {
    const c = this.ch[i], ctrl = c.ctrl, bus = this.gba.bus;
    const srcCtrl = (ctrl >> 7) & 3;
    const sInc = srcCtrl === 1 ? -4 : srcCtrl === 2 ? 0 : 4;
    let src = c.src;
    for (let k = 0; k < 4; k++) {
      bus.write32(c.dad, bus.read32(src & ~3));
      src += sInc;
    }
    c.src = src >>> 0;
    if (ctrl & 0x4000) this.gba.raiseIRQ(0x100 << i);
    if (!(ctrl & 0x200)) c.ctrl &= ~0x8000;
  }
}
