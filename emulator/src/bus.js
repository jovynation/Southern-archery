// Memory map, I/O register dispatch and access timing.

import { buildBiosStub } from './hle.js';

const N_TABLE = [4, 3, 2, 8];

export class Bus {
  constructor(gba) {
    this.gba = gba;
    this.bios = buildBiosStub();
    this.bios16 = new Uint16Array(this.bios.buffer);
    this.bios32 = new Int32Array(this.bios.buffer);
    this.ewram = new Uint8Array(0x40000);
    this.ewram16 = new Uint16Array(this.ewram.buffer);
    this.ewram32 = new Int32Array(this.ewram.buffer);
    this.iwram = new Uint8Array(0x8000);
    this.iwram16 = new Uint16Array(this.iwram.buffer);
    this.iwram32 = new Int32Array(this.iwram.buffer);
    this.pal = new Uint8Array(0x400);
    this.pal16 = new Uint16Array(this.pal.buffer);
    this.pal32 = new Int32Array(this.pal.buffer);
    this.vram = new Uint8Array(0x18000);
    this.vram16 = new Uint16Array(this.vram.buffer);
    this.vram32 = new Int32Array(this.vram.buffer);
    this.oam = new Uint8Array(0x400);
    this.oam16 = new Uint16Array(this.oam.buffer);
    this.oam32 = new Int32Array(this.oam.buffer);
    this.io = new Uint16Array(0x200);
    this.rom = new Uint8Array(4);
    this.rom16 = new Uint16Array(this.rom.buffer);
    this.rom32 = new Int32Array(this.rom.buffer);
    this.romSize = 0;
    this.biosLatch = 0xe129f000 | 0;
    this.codeCost16 = new Uint8Array(256);
    this.codeCost32 = new Uint8Array(256);
    this.dataCost16 = new Uint8Array(256);
    this.dataCost32 = new Uint8Array(256);
    this.waitcnt = 0;
    this.setWaitcnt(0);
  }

  loadROM(data) {
    const size = (data.length + 3) & ~3;
    this.rom = new Uint8Array(size);
    this.rom.set(data);
    this.rom16 = new Uint16Array(this.rom.buffer);
    this.rom32 = new Int32Array(this.rom.buffer);
    this.romSize = data.length;
  }

  reset() {
    this.ewram.fill(0); this.iwram.fill(0); this.pal.fill(0);
    this.vram.fill(0); this.oam.fill(0); this.io.fill(0);
    this.biosLatch = 0xe129f000 | 0;
    this.setWaitcnt(0);
  }

  setWaitcnt(v) {
    this.waitcnt = v;
    const ws0n = N_TABLE[(v >> 2) & 3], ws0s = (v & 0x10) ? 1 : 2;
    const ws1n = N_TABLE[(v >> 5) & 3], ws1s = (v & 0x80) ? 1 : 4;
    const ws2n = N_TABLE[(v >> 8) & 3], ws2s = (v & 0x400) ? 1 : 8;
    const sram = N_TABLE[v & 3];
    const prefetch = (v & 0x4000) !== 0;
    this.codeCost16.fill(1); this.codeCost32.fill(1);
    this.dataCost16.fill(1); this.dataCost32.fill(1);
    this.codeCost16[2] = this.dataCost16[2] = 3;
    this.codeCost32[2] = this.dataCost32[2] = 6;
    this.codeCost32[5] = this.dataCost32[5] = 2;
    this.codeCost32[6] = this.dataCost32[6] = 2;
    const set = (lo, n, s) => {
      for (let r = lo; r < lo + 2; r++) {
        this.dataCost16[r] = 1 + n;
        this.dataCost32[r] = 2 + n + s;
        this.codeCost16[r] = prefetch ? 1 : 1 + s;
        this.codeCost32[r] = prefetch ? 2 : 2 + 2 * s;
      }
    };
    set(8, ws0n, ws0s); set(10, ws1n, ws1s); set(12, ws2n, ws2s);
    this.dataCost16[14] = this.dataCost32[14] = 1 + sram;
    this.dataCost16[15] = this.dataCost32[15] = 1 + sram;
  }

  // ----------------------------------------------------------- code fetch --
  fetch16(addr) {
    const region = addr >>> 24;
    this.gba.cpu.cycles += this.codeCost16[region];
    if (region === 8 || region === 9) {
      const o = addr & 0x1ffffff;
      if (o < this.romSize) return this.rom16[o >> 1];
    } else if (region === 3) {
      return this.iwram16[(addr & 0x7fff) >> 1];
    } else if (region === 0 && addr < 0x4000) {
      const v = this.bios16[addr >> 1];
      this.biosLatch = v | (v << 16);
      return v;
    }
    return this.read16Raw(addr);
  }

  fetch32(addr) {
    const region = addr >>> 24;
    this.gba.cpu.cycles += this.codeCost32[region];
    if (region === 8 || region === 9) {
      const o = addr & 0x1ffffff;
      if (o < this.romSize) return this.rom32[o >> 2];
    } else if (region === 3) {
      return this.iwram32[(addr & 0x7fff) >> 2];
    } else if (region === 0 && addr < 0x4000) {
      const v = this.bios32[addr >> 2];
      this.biosLatch = this.bios32[((addr + 8) & 0x3fff) >> 2]; // prefetched opcode
      return v;
    }
    return this.read32Raw(addr);
  }

  // ---------------------------------------------------------------- reads --
  openBus() {
    const cpu = this.gba.cpu;
    if (cpu.T) {
      const v = this.peek16(cpu.r[15]);
      return v | (v << 16);
    }
    return this.peek32(cpu.r[15]);
  }

  peek16(addr) {
    switch (addr >>> 24) {
      case 2: return this.ewram16[(addr & 0x3ffff) >> 1];
      case 3: return this.iwram16[(addr & 0x7fff) >> 1];
      case 8: case 9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1fffffe;
        return o < this.romSize ? this.rom16[o >> 1] : (o >> 1) & 0xffff;
      }
      default: return 0;
    }
  }

  peek32(addr) {
    switch (addr >>> 24) {
      case 2: return this.ewram32[(addr & 0x3ffff) >> 2];
      case 3: return this.iwram32[(addr & 0x7fff) >> 2];
      case 8: case 9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1fffffc;
        return o < this.romSize ? this.rom32[o >> 2] : (((o >> 1) & 0xffff) | ((((o >> 1) + 1) & 0xffff) << 16));
      }
      default: return 0;
    }
  }

  read8(addr) {
    const region = addr >>> 24;
    this.gba.cpu.cycles += this.dataCost16[region];
    switch (region) {
      case 0x0:
        if (addr < 0x4000) {
          if (this.gba.cpu.pc < 0x4000) return this.bios[addr];
          return (this.biosLatch >>> ((addr & 3) << 3)) & 0xff;
        }
        return (this.openBus() >>> ((addr & 3) << 3)) & 0xff;
      case 0x2: return this.ewram[addr & 0x3ffff];
      case 0x3: return this.iwram[addr & 0x7fff];
      case 0x4: {
        const o = addr & 0xffffff;
        if (o >= 0x400) return 0;
        const v = this.gba.ioRead16(o & ~1);
        return (o & 1) ? v >>> 8 : v & 0xff;
      }
      case 0x5: return this.pal[addr & 0x3ff];
      case 0x6: { let o = addr & 0x1ffff; if (o >= 0x18000) o -= 0x8000; return this.vram[o]; }
      case 0x7: return this.oam[addr & 0x3ff];
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1ffffff;
        if (this.gba.cart.gpioReadable && o >= 0xc4 && o < 0xca) {
          const v = this.gba.cart.gpioRead(o & ~1);
          return (o & 1) ? v >>> 8 : v & 0xff;
        }
        if (region === 0xd && this.gba.cart.isEeprom(addr)) return this.gba.cart.eepromRead() & 0xff;
        if (o < this.romSize) return this.rom[o];
        return ((o >> 1) >>> ((o & 1) << 3)) & 0xff;
      }
      case 0xe: case 0xf: return this.gba.cart.readSave8(addr & 0xffff);
      default: return (this.openBus() >>> ((addr & 3) << 3)) & 0xff;
    }
  }

  read16(addr) {
    this.gba.cpu.cycles += this.dataCost16[addr >>> 24];
    return this.read16Raw(addr);
  }

  read16Raw(addr) {
    const region = addr >>> 24;
    switch (region) {
      case 0x0:
        if (addr < 0x4000) {
          if (this.gba.cpu.pc < 0x4000) return this.bios16[addr >> 1];
          return (this.biosLatch >>> ((addr & 2) << 3)) & 0xffff;
        }
        return (this.openBus() >>> ((addr & 2) << 3)) & 0xffff;
      case 0x2: return this.ewram16[(addr & 0x3ffff) >> 1];
      case 0x3: return this.iwram16[(addr & 0x7fff) >> 1];
      case 0x4: {
        const o = addr & 0xfffffe;
        if (o >= 0x400) return 0;
        return this.gba.ioRead16(o);
      }
      case 0x5: return this.pal16[(addr & 0x3ff) >> 1];
      case 0x6: { let o = addr & 0x1ffff; if (o >= 0x18000) o -= 0x8000; return this.vram16[o >> 1]; }
      case 0x7: return this.oam16[(addr & 0x3ff) >> 1];
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1fffffe;
        if (this.gba.cart.gpioReadable && o >= 0xc4 && o < 0xca) return this.gba.cart.gpioRead(o);
        if (region === 0xd && this.gba.cart.isEeprom(addr)) return this.gba.cart.eepromRead();
        if (o < this.romSize) return this.rom16[o >> 1];
        return (o >> 1) & 0xffff;
      }
      case 0xe: case 0xf: return this.gba.cart.readSave8(addr & 0xffff) * 0x0101;
      default: return (this.openBus() >>> ((addr & 2) << 3)) & 0xffff;
    }
  }

  read32(addr) {
    this.gba.cpu.cycles += this.dataCost32[addr >>> 24];
    return this.read32Raw(addr);
  }

  read32Raw(addr) {
    const region = addr >>> 24;
    switch (region) {
      case 0x0:
        if (addr < 0x4000) {
          if (this.gba.cpu.pc < 0x4000) return this.bios32[addr >> 2];
          return this.biosLatch;
        }
        return this.openBus();
      case 0x2: return this.ewram32[(addr & 0x3ffff) >> 2];
      case 0x3: return this.iwram32[(addr & 0x7fff) >> 2];
      case 0x4: {
        const o = addr & 0xfffffc;
        if (o >= 0x400) return 0;
        return this.gba.ioRead16(o) | (this.gba.ioRead16(o + 2) << 16);
      }
      case 0x5: return this.pal32[(addr & 0x3ff) >> 2];
      case 0x6: { let o = addr & 0x1ffff; if (o >= 0x18000) o -= 0x8000; return this.vram32[o >> 2]; }
      case 0x7: return this.oam32[(addr & 0x3ff) >> 2];
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1fffffc;
        if (this.gba.cart.gpioReadable && o >= 0xc4 && o < 0xca) {
          return this.gba.cart.gpioRead(o) | (this.gba.cart.gpioRead(o + 2) << 16);
        }
        if (region === 0xd && this.gba.cart.isEeprom(addr)) return this.gba.cart.eepromRead();
        if (o < this.romSize) return this.rom32[o >> 2];
        return ((o >> 1) & 0xffff) | ((((o >> 1) + 1) & 0xffff) << 16);
      }
      case 0xe: case 0xf: return Math.imul(this.gba.cart.readSave8(addr & 0xffff), 0x01010101);
      default: return this.openBus();
    }
  }

  // --------------------------------------------------------------- writes --
  write8(addr, val) {
    const region = addr >>> 24;
    this.gba.cpu.storeSeen = true;
    this.gba.cpu.cycles += this.dataCost16[region];
    switch (region) {
      case 0x2: this.ewram[addr & 0x3ffff] = val; break;
      case 0x3: this.iwram[addr & 0x7fff] = val; break;
      case 0x4: {
        const o = addr & 0xffffff;
        if (o < 0x400) this.gba.ioWrite8(o, val & 0xff);
        break;
      }
      case 0x5: this.pal16[(addr & 0x3fe) >> 1] = (val & 0xff) * 0x101; break;
      case 0x6: {
        let o = addr & 0x1ffff; if (o >= 0x18000) o -= 0x8000;
        const limit = (this.io[0] & 7) >= 3 ? 0x14000 : 0x10000;
        if (o < limit) this.vram16[o >> 1] = (val & 0xff) * 0x101;
        break;
      }
      case 0x7: break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1ffffff;
        if (o >= 0xc4 && o < 0xca) this.gba.cart.gpioWrite(o & ~1, val & 0xff);
        break;
      }
      case 0xe: case 0xf: this.gba.cart.writeSave8(addr & 0xffff, val & 0xff); break;
      default: break;
    }
  }

  write16(addr, val) {
    const region = addr >>> 24;
    this.gba.cpu.storeSeen = true;
    this.gba.cpu.cycles += this.dataCost16[region];
    switch (region) {
      case 0x2: this.ewram16[(addr & 0x3ffff) >> 1] = val; break;
      case 0x3: this.iwram16[(addr & 0x7fff) >> 1] = val; break;
      case 0x4: {
        const o = addr & 0xfffffe;
        if (o < 0x400) this.gba.ioWrite16(o, val & 0xffff);
        break;
      }
      case 0x5: this.pal16[(addr & 0x3ff) >> 1] = val; break;
      case 0x6: { let o = addr & 0x1ffff; if (o >= 0x18000) o -= 0x8000; this.vram16[o >> 1] = val; break; }
      case 0x7: this.oam16[(addr & 0x3ff) >> 1] = val; break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1fffffe;
        if (o >= 0xc4 && o < 0xca) this.gba.cart.gpioWrite(o, val & 0xffff);
        else if (region === 0xd && this.gba.cart.isEeprom(addr)) this.gba.cart.eepromWrite(val & 1);
        break;
      }
      case 0xe: case 0xf:
        this.gba.cart.writeSave8(addr & 0xffff, (val >>> ((addr & 1) << 3)) & 0xff);
        break;
      default: break;
    }
  }

  write32(addr, val) {
    const region = addr >>> 24;
    this.gba.cpu.storeSeen = true;
    this.gba.cpu.cycles += this.dataCost32[region];
    switch (region) {
      case 0x2: this.ewram32[(addr & 0x3ffff) >> 2] = val; break;
      case 0x3: this.iwram32[(addr & 0x7fff) >> 2] = val; break;
      case 0x4: {
        const o = addr & 0xfffffc;
        if (o < 0x400) this.gba.ioWrite32(o, val);
        break;
      }
      case 0x5: this.pal32[(addr & 0x3ff) >> 2] = val; break;
      case 0x6: { let o = addr & 0x1ffff; if (o >= 0x18000) o -= 0x8000; this.vram32[o >> 2] = val; break; }
      case 0x7: this.oam32[(addr & 0x3ff) >> 2] = val; break;
      case 0x8: case 0x9: case 0xa: case 0xb: case 0xc: case 0xd: {
        const o = addr & 0x1fffffc;
        if (o >= 0xc4 && o < 0xca) {
          this.gba.cart.gpioWrite(o, val & 0xffff);
          this.gba.cart.gpioWrite(o + 2, val >>> 16);
        } else if (region === 0xd && this.gba.cart.isEeprom(addr)) this.gba.cart.eepromWrite(val & 1);
        break;
      }
      case 0xe: case 0xf:
        this.gba.cart.writeSave8(addr & 0xffff, (val >>> ((addr & 3) << 3)) & 0xff);
        break;
      default: break;
    }
  }
}
