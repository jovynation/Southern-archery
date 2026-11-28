// High-level emulation of the GBA BIOS. No BIOS image is required: a tiny
// hand-assembled stub provides the exception vectors and the IRQ dispatcher,
// and SWI calls are implemented here in JavaScript.

import { MODE_SYS } from './cpu.js';

export function buildBiosStub() {
  const bios = new Uint8Array(0x4000);
  const w = new DataView(bios.buffer);
  const put = (addr, op) => w.setUint32(addr, op >>> 0, true);
  put(0x00, 0xe3a0f302); // mov pc, #0x08000000      (reset)
  put(0x04, 0xe1b0f00e); // movs pc, lr               (undefined)
  put(0x08, 0xe1b0f00e); // movs pc, lr               (swi, unused: HLE)
  put(0x0c, 0xe25ef004); // subs pc, lr, #4           (prefetch abort)
  put(0x10, 0xe25ef008); // subs pc, lr, #8           (data abort)
  put(0x14, 0xe25ef004); // reserved
  put(0x18, 0xea000042); // b 0x128                   (irq)
  put(0x1c, 0xe25ef004); // subs pc, lr, #4           (fiq)
  put(0x128, 0xe92d500f); // stmfd sp!, {r0-r3, r12, lr}
  put(0x12c, 0xe3a00301); // mov r0, #0x04000000
  put(0x130, 0xe28fe000); // add lr, pc, #0
  put(0x134, 0xe510f004); // ldr pc, [r0, #-4]
  put(0x138, 0xe8bd500f); // ldmfd sp!, {r0-r3, r12, lr}
  put(0x13c, 0xe25ef004); // subs pc, lr, #4
  put(0x144, 0xe55ec002); // (never executed; matches real BIOS open-bus value)
  return bios;
}

export class HLE {
  constructor(gba) {
    this.gba = gba;
    this.warned = new Set();
    this.waiting = false; // an IntrWait is in progress and will be re-executed
  }

  swi(n) {
    const gba = this.gba, cpu = gba.cpu, r = cpu.r;
    switch (n) {
      case 0x00: this.softReset(); break;
      case 0x01: this.registerRamReset(r[0]); break;
      case 0x02: gba.halt(); break;
      case 0x03: gba.halt(); break;
      case 0x04: this.intrWait(r[0], r[1] & 0xffff); break;
      case 0x05: r[0] = 1; r[1] = 1; this.intrWait(1, 1); break;
      case 0x06: this.div(r[0], r[1]); break;
      case 0x07: this.div(r[1], r[0]); break;
      case 0x08: r[0] = Math.floor(Math.sqrt(r[0] >>> 0)); break;
      case 0x09: r[0] = this.arcTan((r[0] << 16) >> 16); break;
      case 0x0a: r[0] = this.arcTan2((r[0] << 16) >> 16, (r[1] << 16) >> 16) & 0xffff; break;
      case 0x0b: this.cpuSet(); break;
      case 0x0c: this.cpuFastSet(); break;
      case 0x0d: r[0] = 0xbaae187f | 0; break;
      case 0x0e: this.bgAffineSet(); break;
      case 0x0f: this.objAffineSet(); break;
      case 0x10: this.bitUnPack(); break;
      case 0x11: this.lz77(false); break;
      case 0x12: this.lz77(true); break;
      case 0x13: this.huffman(); break;
      case 0x14: this.rle(false); break;
      case 0x15: this.rle(true); break;
      case 0x16: this.diff8(false); break;
      case 0x17: this.diff8(true); break;
      case 0x18: this.diff16(); break;
      case 0x19: {
        const io = gba.bus.io;
        io[0x88 >> 1] = (io[0x88 >> 1] & 0xfc00) | (r[0] ? 0x200 : 0);
        break;
      }
      case 0x1f: this.midiKey2Freq(); break;
      case 0x25: r[0] = 1; break; // MultiBoot: report failure
      case 0x26: gba.reset(); break;
      case 0x27: gba.halt(); break;
      case 0x1a: case 0x1b: case 0x1c: case 0x1d: case 0x1e:
      case 0x20: case 0x21: case 0x22: case 0x23: case 0x24:
      case 0x28: case 0x29: case 0x2a:
        break; // BIOS sound driver: games ship their own mixer
      default:
        if (!this.warned.has(n)) {
          this.warned.add(n);
          if (gba.log) gba.log(`unimplemented SWI 0x${n.toString(16)}`);
        }
    }
    gba.bus.biosLatch = 0xe3a02004 | 0;
  }

  intrWait(discard, flags) {
    const gba = this.gba, cpu = gba.cpu, bus = gba.bus;
    gba.writeIME(1);
    const idx = 0x7ff8 >> 1;
    let biosIF = bus.iwram16[idx];
    if (discard && !this.waiting) {
      biosIF &= ~flags;
      bus.iwram16[idx] = biosIF;
    }
    if (biosIF & flags) {
      bus.iwram16[idx] = biosIF & ~flags;
      this.waiting = false;
      return;
    }
    this.waiting = true;
    // Re-execute this SWI once the interrupt handler has run.
    cpu.pc = cpu.pc - (cpu.T ? 2 : 4);
    gba.halt();
  }

  div(num, den) {
    const r = this.gba.cpu.r;
    if (den === 0) {
      r[0] = num < 0 ? -1 : 1;
      r[1] = num;
      r[3] = 1;
      return;
    }
    const q = (num / den) | 0;
    r[0] = q;
    r[1] = (num - Math.imul(q, den)) | 0;
    r[3] = Math.abs(q) | 0;
  }

  arcTan(i) {
    const a = -(Math.imul(i, i) >> 14);
    let b = (Math.imul(0xa9, a) >> 14) + 0x390;
    b = (Math.imul(b, a) >> 14) + 0x91c;
    b = (Math.imul(b, a) >> 14) + 0xfb6;
    b = (Math.imul(b, a) >> 14) + 0x16aa;
    b = (Math.imul(b, a) >> 14) + 0x2081;
    b = (Math.imul(b, a) >> 14) + 0x3651;
    b = (Math.imul(b, a) >> 14) + 0xa2f9;
    return Math.imul(i, b) >> 16;
  }

  arcTan2(x, y) {
    if (!y) return x >= 0 ? 0 : 0x8000;
    if (!x) return y >= 0 ? 0x4000 : 0xc000;
    if (y >= 0) {
      if (x >= 0) {
        if (x >= y) return this.arcTan(((y << 14) / x) | 0);
      } else if (-x >= y) {
        return this.arcTan(((y << 14) / x) | 0) + 0x8000;
      }
      return 0x4000 - this.arcTan(((x << 14) / y) | 0);
    }
    if (x <= 0) {
      if (-x > -y) return this.arcTan(((y << 14) / x) | 0) + 0x8000;
    } else if (x >= -y) {
      return this.arcTan(((y << 14) / x) | 0) + 0x10000;
    }
    return 0xc000 - this.arcTan(((x << 14) / y) | 0);
  }

  cpuSet() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    let src = r[0], dst = r[1];
    const cnt = r[2];
    const count = cnt & 0x1fffff;
    const fill = cnt & 0x1000000;
    if (cnt & 0x4000000) {
      src &= ~3; dst &= ~3;
      if (fill) {
        const v = bus.read32(src);
        for (let i = 0; i < count; i++) bus.write32(dst + i * 4, v);
      } else {
        for (let i = 0; i < count; i++) bus.write32(dst + i * 4, bus.read32(src + i * 4));
      }
    } else {
      src &= ~1; dst &= ~1;
      if (fill) {
        const v = bus.read16(src);
        for (let i = 0; i < count; i++) bus.write16(dst + i * 2, v);
      } else {
        for (let i = 0; i < count; i++) bus.write16(dst + i * 2, bus.read16(src + i * 2));
      }
    }
  }

  cpuFastSet() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    const src = r[0] & ~3, dst = r[1] & ~3;
    const cnt = r[2];
    const count = ((cnt & 0x1fffff) + 7) & ~7;
    if (cnt & 0x1000000) {
      const v = bus.read32(src);
      for (let i = 0; i < count; i++) bus.write32(dst + i * 4, v);
    } else {
      for (let i = 0; i < count; i++) bus.write32(dst + i * 4, bus.read32(src + i * 4));
    }
  }

  bgAffineSet() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    let src = r[0], dst = r[1];
    let n = r[2];
    while (n-- > 0) {
      const ox = bus.read32(src) / 256;
      const oy = bus.read32(src + 4) / 256;
      const cx = (bus.read16(src + 8) << 16) >> 16;
      const cy = (bus.read16(src + 10) << 16) >> 16;
      const sx = ((bus.read16(src + 12) << 16) >> 16) / 256;
      const sy = ((bus.read16(src + 14) << 16) >> 16) / 256;
      const theta = (bus.read16(src + 16) >> 8) / 128 * Math.PI;
      src += 20;
      const cos = Math.cos(theta), sin = Math.sin(theta);
      const a = cos * sx, b = -sin * sx, c = sin * sy, d = cos * sy;
      const rx = ox - (a * cx + b * cy);
      const ry = oy - (c * cx + d * cy);
      bus.write16(dst, (a * 256) & 0xffff);
      bus.write16(dst + 2, (b * 256) & 0xffff);
      bus.write16(dst + 4, (c * 256) & 0xffff);
      bus.write16(dst + 6, (d * 256) & 0xffff);
      bus.write32(dst + 8, (rx * 256) | 0);
      bus.write32(dst + 12, (ry * 256) | 0);
      dst += 16;
    }
  }

  objAffineSet() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    let src = r[0], dst = r[1];
    let n = r[2];
    const diff = r[3];
    while (n-- > 0) {
      const sx = ((bus.read16(src) << 16) >> 16) / 256;
      const sy = ((bus.read16(src + 2) << 16) >> 16) / 256;
      const theta = (bus.read16(src + 4) >> 8) / 128 * Math.PI;
      src += 8;
      const cos = Math.cos(theta), sin = Math.sin(theta);
      const a = cos * sx, b = -sin * sx, c = sin * sy, d = cos * sy;
      bus.write16(dst, (a * 256) & 0xffff);
      bus.write16(dst + diff, (b * 256) & 0xffff);
      bus.write16(dst + diff * 2, (c * 256) & 0xffff);
      bus.write16(dst + diff * 3, (d * 256) & 0xffff);
      dst += diff * 4;
    }
  }

  bitUnPack() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    let src = r[0], dst = r[1];
    const info = r[2];
    const len = bus.read16(info);
    const sw = bus.read8(info + 2);
    const dw = bus.read8(info + 3);
    const offWord = bus.read32(info + 4);
    const off = offWord & 0x7fffffff;
    const zero = offWord >>> 31;
    if (![1, 2, 4, 8].includes(sw) || ![1, 2, 4, 8, 16, 32].includes(dw)) return;
    const smask = (1 << sw) - 1;
    const dmask = dw === 32 ? 0xffffffff : (1 << dw) - 1;
    let out = 0, bits = 0;
    for (let i = 0; i < len; i++) {
      const byte = bus.read8(src + i);
      for (let b = 0; b < 8; b += sw) {
        let v = (byte >> b) & smask;
        if (v || zero) v += off;
        out = (out | ((v & dmask) << bits)) >>> 0;
        bits += dw;
        if (bits >= 32) {
          bus.write32(dst, out | 0);
          dst += 4; out = 0; bits = 0;
        }
      }
    }
  }

  writeOut(dst, out, vram) {
    const bus = this.gba.bus;
    if (vram) {
      for (let i = 0; i < out.length; i += 2) bus.write16(dst + i, out[i] | ((out[i + 1] || 0) << 8));
    } else {
      for (let i = 0; i < out.length; i++) bus.write8(dst + i, out[i]);
    }
  }

  lz77(vram) {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    let src = r[0];
    const dst = r[1];
    const header = bus.read32(src);
    src += 4;
    const size = Math.min(header >>> 8, 0x200000);
    const out = new Uint8Array(size);
    let o = 0;
    while (o < size) {
      const flags = bus.read8(src++);
      for (let b = 0; b < 8 && o < size; b++) {
        if (flags & (0x80 >> b)) {
          const b1 = bus.read8(src++), b2 = bus.read8(src++);
          const disp = (((b1 & 0xf) << 8) | b2) + 1;
          let len = (b1 >> 4) + 3;
          for (; len > 0 && o < size; len--, o++) out[o] = o >= disp ? out[o - disp] : 0;
        } else {
          out[o++] = bus.read8(src++);
        }
      }
    }
    this.writeOut(dst, out, vram);
  }

  huffman() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    const src = r[0];
    let dst = r[1];
    const header = bus.read32(src);
    const dataSize = header & 0xf;
    const size = Math.min(header >>> 8, 0x200000);
    if (dataSize !== 4 && dataSize !== 8) return;
    const treeBase = src + 5;
    let bs = src + 4 + (bus.read8(src + 4) + 1) * 2;
    let node = treeBase;
    let nodeVal = bus.read8(node);
    let out = 0, bits = 0, written = 0;
    while (written < size) {
      const word = bus.read32(bs) >>> 0;
      bs += 4;
      for (let bit = 31; bit >= 0 && written < size; bit--) {
        const dir = (word >>> bit) & 1;
        const next = (node & ~1) + (nodeVal & 0x3f) * 2 + 2 + dir;
        const isData = dir ? (nodeVal & 0x40) : (nodeVal & 0x80);
        if (isData) {
          const value = bus.read8(next);
          out = (out | ((value & ((1 << dataSize) - 1)) << bits)) >>> 0;
          bits += dataSize;
          node = treeBase;
          nodeVal = bus.read8(treeBase);
          if (bits === 32) {
            bus.write32(dst, out | 0);
            dst += 4; written += 4; out = 0; bits = 0;
          }
        } else {
          node = next;
          nodeVal = bus.read8(next);
        }
      }
    }
  }

  rle(vram) {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    let src = r[0];
    const dst = r[1];
    const header = bus.read32(src);
    src += 4;
    const size = Math.min(header >>> 8, 0x200000);
    const out = new Uint8Array(size);
    let o = 0;
    while (o < size) {
      const flag = bus.read8(src++);
      if (flag & 0x80) {
        let len = (flag & 0x7f) + 3;
        const v = bus.read8(src++);
        for (; len > 0 && o < size; len--) out[o++] = v;
      } else {
        let len = (flag & 0x7f) + 1;
        for (; len > 0 && o < size; len--) out[o++] = bus.read8(src++);
      }
    }
    this.writeOut(dst, out, vram);
  }

  diff8(vram) {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    const src = r[0], dst = r[1];
    const size = Math.min(bus.read32(src) >>> 8, 0x200000);
    const out = new Uint8Array(size);
    let v = 0;
    for (let i = 0; i < size; i++) {
      v = (v + bus.read8(src + 4 + i)) & 0xff;
      out[i] = v;
    }
    this.writeOut(dst, out, vram);
  }

  diff16() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    const src = r[0], dst = r[1];
    const size = Math.min(bus.read32(src) >>> 8, 0x200000);
    let v = 0;
    for (let i = 0; i + 1 < size; i += 2) {
      v = (v + bus.read16(src + 4 + i)) & 0xffff;
      bus.write16(dst + i, v);
    }
  }

  midiKey2Freq() {
    const r = this.gba.cpu.r, bus = this.gba.bus;
    const freq = bus.read32(r[0] + 4) >>> 0;
    r[0] = Math.floor(freq / Math.pow(2, (180 - r[1] - r[2] / 256) / 12)) | 0;
  }

  registerRamReset(flags) {
    const gba = this.gba, bus = gba.bus;
    gba.ioWrite16(0x000, 0x0080);
    if (flags & 0x01) bus.ewram.fill(0);
    if (flags & 0x02) bus.iwram.fill(0, 0, 0x7e00);
    if (flags & 0x04) bus.pal.fill(0);
    if (flags & 0x08) bus.vram.fill(0);
    if (flags & 0x10) bus.oam.fill(0);
    if (flags & 0x20) {
      for (let a = 0x120; a < 0x160; a += 2) gba.ioWrite16(a, 0);
      gba.ioWrite16(0x134, 0x8000);
    }
    if (flags & 0x40) {
      gba.ioWrite16(0x084, 0x80);
      for (let a = 0x060; a < 0x0a8; a += 2) if (a !== 0x084 && a !== 0x088) gba.ioWrite16(a, 0);
      gba.ioWrite16(0x084, 0);
      gba.ioWrite16(0x088, 0x200);
    }
    if (flags & 0x80) {
      for (let a = 0x004; a < 0x060; a += 2) gba.ioWrite16(a, 0);
      gba.ioWrite16(0x020, 0x100); gba.ioWrite16(0x026, 0x100);
      gba.ioWrite16(0x030, 0x100); gba.ioWrite16(0x036, 0x100);
      for (let a = 0x0b0; a < 0x0e0; a += 2) gba.ioWrite16(a, 0);
      for (let a = 0x100; a < 0x110; a += 2) gba.ioWrite16(a, 0);
      gba.ioWrite16(0x200, 0);
      gba.ioWrite16(0x202, 0xffff);
      gba.ioWrite16(0x204, 0);
      gba.ioWrite16(0x208, 0);
    }
  }

  softReset() {
    const gba = this.gba, cpu = gba.cpu, bus = gba.bus;
    const toRam = bus.iwram[0x7ffa] !== 0;
    bus.iwram.fill(0, 0x7e00, 0x8000);
    cpu.switchMode(MODE_SYS);
    cpu.r.fill(0);
    cpu.bankSP[2] = 0x03007fa0; cpu.bankLR[2] = 0; cpu.bankSPSR[2] = 0;
    cpu.bankSP[3] = 0x03007fe0; cpu.bankLR[3] = 0; cpu.bankSPSR[3] = 0;
    cpu.r[13] = 0x03007f00;
    cpu.N = cpu.Z = cpu.C = cpu.V = 0;
    cpu.I = 0; cpu.F = 0; cpu.T = 0;
    cpu.pc = toRam ? 0x02000000 : 0x08000000;
  }
}
