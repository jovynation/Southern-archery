// Cartridge hardware: save memory (SRAM, Flash 64K/128K, EEPROM) and the
// Seiko S-3511 real-time clock used by Pokémon Ruby/Sapphire/Emerald.

const RTC_BYTES = [0, 0, 7, 0, 1, 0, 3, 0];

function bcd(v) { return ((v / 10) | 0) * 16 + (v % 10); }

export class Cart {
  constructor(gba) {
    this.gba = gba;
    this.saveType = 'none';
    this.save = new Uint8Array(0);
    this.dirty = false;
    this.hasRtc = false;
    this.title = '';
    this.code = '';
    this.rtcOffsetMs = 0;
    this.resetState();
  }

  resetState() {
    // Flash
    this.flashState = 0; // command sequence position
    this.flashId = false;
    this.flashErase = false;
    this.flashWrite = false;
    this.flashBankSel = false;
    this.flashBank = 0;
    // EEPROM
    this.eepBits = [];
    this.eepReadBuf = [];
    this.eepReadPos = 0;
    this.eepAddrBits = 0;
    // GPIO / RTC
    this.gpioDir = 0;
    this.gpioReadable = false;
    this.gpioOut = 0;
    this.rtcState = 0; // 0 idle, 1 command, 2 write, 3 read, 4 done
    this.rtcPrevSck = 0;
    this.rtcPrevCs = 0;
    this.rtcBits = 0;
    this.rtcBitCount = 0;
    this.rtcCmd = 0;
    this.rtcBytesLeft = 0;
    this.rtcBuf = new Uint8Array(7);
    this.rtcIdx = 0;
    this.rtcSio = 0;
    this.rtcControl = 0x40;
  }

  detect(rom) {
    const text = new TextDecoder('latin1').decode(rom);
    this.title = text.substring(0xa0, 0xac).replace(/\0+$/, '').trim();
    this.code = text.substring(0xac, 0xb0);
    if (text.includes('EEPROM_V')) this.setSaveType('eeprom', 0x2000);
    else if (text.includes('FLASH1M_V')) this.setSaveType('flash128', 0x20000);
    else if (text.includes('FLASH512_V') || text.includes('FLASH_V')) this.setSaveType('flash64', 0x10000);
    else if (text.includes('SRAM_V') || text.includes('SRAM_F_V')) this.setSaveType('sram', 0x8000);
    else this.setSaveType('sram', 0x8000);
    this.hasRtc = text.includes('SIIRTC_V');
    this.resetState();
  }

  setSaveType(type, size) {
    this.saveType = type;
    this.save = new Uint8Array(size).fill(0xff);
    this.eepromSize = type === 'eeprom' ? size : 0;
  }

  loadSave(data) {
    if (!data || !data.length) return;
    if (this.saveType === 'eeprom') {
      // EEPROM size is determined by the file when known.
      const size = data.length >= 0x2000 ? 0x2000 : 0x200;
      this.save = new Uint8Array(size).fill(0xff);
      this.eepromSize = size;
    }
    this.save.set(data.subarray(0, this.save.length));
  }

  // ------------------------------------------------------------- SRAM/Flash -
  readSave8(off) {
    switch (this.saveType) {
      case 'sram': return this.save[off & 0x7fff];
      case 'flash64': case 'flash128':
        if (this.flashId && off < 2) {
          if (this.saveType === 'flash128') return off === 0 ? 0x62 : 0x13; // Sanyo
          return off === 0 ? 0x32 : 0x1b; // Panasonic
        }
        return this.save[(this.flashBank << 16) | off];
      default: return 0xff;
    }
  }

  writeSave8(off, val) {
    switch (this.saveType) {
      case 'sram':
        this.save[off & 0x7fff] = val;
        this.dirty = true;
        break;
      case 'flash64': case 'flash128':
        this.flashCommand(off, val);
        break;
      default: break;
    }
  }

  flashCommand(off, val) {
    if (this.flashWrite) {
      this.save[(this.flashBank << 16) | off] = val;
      this.flashWrite = false;
      this.dirty = true;
      return;
    }
    if (this.flashBankSel) {
      if (off === 0) this.flashBank = this.saveType === 'flash128' ? val & 1 : 0;
      this.flashBankSel = false;
      return;
    }
    if (this.flashState === 0) {
      if (off === 0x5555 && val === 0xaa) this.flashState = 1;
    } else if (this.flashState === 1) {
      this.flashState = (off === 0x2aaa && val === 0x55) ? 2 : 0;
    } else if (this.flashState === 2) {
      this.flashState = 0;
      if (off === 0x5555) {
        switch (val) {
          case 0x90: this.flashId = true; break;
          case 0xf0: this.flashId = false; break;
          case 0x80: this.flashErase = true; break;
          case 0x10:
            if (this.flashErase) { this.save.fill(0xff); this.dirty = true; }
            this.flashErase = false;
            break;
          case 0xa0: this.flashWrite = true; break;
          case 0xb0: this.flashBankSel = true; break;
          default: break;
        }
      } else if (val === 0x30 && this.flashErase) {
        const base = (this.flashBank << 16) | (off & 0xf000);
        this.save.fill(0xff, base, base + 0x1000);
        this.flashErase = false;
        this.dirty = true;
      }
    }
  }

  // ------------------------------------------------------------------ EEPROM -
  isEeprom(addr) {
    if (this.saveType !== 'eeprom') return false;
    return this.gba.bus.romSize > 0x1000000 ? addr >= 0x0dffff00 : true;
  }

  eepromRead() {
    if (this.eepReadPos < this.eepReadBuf.length) return this.eepReadBuf[this.eepReadPos++];
    return 1;
  }

  eepromWrite(bit) {
    this.eepBits.push(bit);
    const bits = this.eepBits;
    if (bits.length < 2) return;
    const req = (bits[0] << 1) | bits[1];
    // Address width: 6 bits for 512 B, 14 bits for 8 KB. Infer from DMA length.
    const dmaLen = this.gba.dma.ch[3].count;
    const addrBits = this.eepromSize === 0x200 ? 6 : 14;
    if (req === 3) { // read request: 2 + addr + 1
      if (bits.length === 2 + addrBits + 1 || (dmaLen && bits.length === dmaLen)) {
        let addr = 0;
        for (let i = 0; i < addrBits; i++) addr = (addr << 1) | bits[2 + i];
        const base = (addr & 0x3ff) * 8;
        const out = [0, 0, 0, 0];
        for (let b = 0; b < 8; b++) {
          const byte = this.save[(base + b) % this.save.length];
          for (let k = 7; k >= 0; k--) out.push((byte >> k) & 1);
        }
        this.eepReadBuf = out;
        this.eepReadPos = 0;
        this.eepBits = [];
      }
    } else if (req === 2) { // write: 2 + addr + 64 + 1
      if (bits.length === 2 + addrBits + 64 + 1) {
        let addr = 0;
        for (let i = 0; i < addrBits; i++) addr = (addr << 1) | bits[2 + i];
        const base = (addr & 0x3ff) * 8;
        for (let b = 0; b < 8; b++) {
          let byte = 0;
          for (let k = 0; k < 8; k++) byte = (byte << 1) | bits[2 + addrBits + b * 8 + k];
          this.save[(base + b) % this.save.length] = byte;
        }
        this.dirty = true;
        this.eepBits = [];
        this.eepReadBuf = [1];
        this.eepReadPos = 0;
      }
    } else {
      this.eepBits = [];
    }
  }

  // -------------------------------------------------------------------- GPIO -
  gpioRead(off) {
    switch (off) {
      case 0xc4: return (this.gpioOut & this.gpioDir) | ((this.rtcSio << 1) & ~this.gpioDir & 0xf);
      case 0xc6: return this.gpioDir;
      case 0xc8: return this.gpioReadable ? 1 : 0;
      default: return 0;
    }
  }

  gpioWrite(off, val) {
    if (!this.hasRtc) return;
    switch (off) {
      case 0xc4: this.gpioOut = val & 0xf; this.rtcPins(); break;
      case 0xc6: this.gpioDir = val & 0xf; break;
      case 0xc8: this.gpioReadable = (val & 1) !== 0; break;
      default: break;
    }
  }

  rtcPins() {
    const v = this.gpioOut;
    const sck = v & 1, sio = (v >> 1) & 1, cs = (v >> 2) & 1;
    if (!cs) {
      this.rtcState = 0;
      this.rtcPrevCs = 0;
      this.rtcPrevSck = sck;
      return;
    }
    if (!this.rtcPrevCs) {
      this.rtcState = 1;
      this.rtcBits = 0;
      this.rtcBitCount = 0;
    }
    if (!this.rtcPrevSck && sck) this.rtcClock(sio);
    this.rtcPrevSck = sck;
    this.rtcPrevCs = cs;
  }

  rtcLatchTime() {
    const d = new Date(Date.now() + this.rtcOffsetMs);
    const b = this.rtcBuf;
    b[0] = bcd(d.getFullYear() % 100);
    b[1] = bcd(d.getMonth() + 1);
    b[2] = bcd(d.getDate());
    b[3] = bcd(d.getDay());
    const h = d.getHours();
    b[4] = (this.rtcControl & 0x40) ? bcd(h) : bcd(h % 12) | (h >= 12 ? 0x80 : 0);
    b[5] = bcd(d.getMinutes());
    b[6] = bcd(d.getSeconds());
  }

  rtcClock(sio) {
    switch (this.rtcState) {
      case 1: {
        this.rtcBits |= sio << this.rtcBitCount;
        if (++this.rtcBitCount < 8) return;
        const byte = this.rtcBits;
        this.rtcBits = 0; this.rtcBitCount = 0;
        if ((byte & 0xf) !== 6) { this.rtcState = 4; return; }
        const cmd = (byte >> 4) & 7;
        const reading = byte >> 7;
        this.rtcCmd = cmd;
        this.rtcBytesLeft = RTC_BYTES[cmd];
        if (cmd === 0) { this.rtcControl = 0; this.rtcState = 4; return; }
        if (cmd === 2 || cmd === 6) {
          this.rtcLatchTime();
          this.rtcIdx = cmd === 6 ? 4 : 0;
        } else if (cmd === 4) {
          this.rtcBuf[0] = this.rtcControl;
          this.rtcIdx = 0;
        }
        if (!this.rtcBytesLeft) { this.rtcState = 4; return; }
        this.rtcState = reading ? 3 : 2;
        return;
      }
      case 2: {
        this.rtcBits |= sio << this.rtcBitCount;
        if (++this.rtcBitCount < 8) return;
        if (this.rtcCmd === 4) this.rtcControl = this.rtcBits & 0x6a;
        this.rtcBits = 0; this.rtcBitCount = 0;
        if (--this.rtcBytesLeft <= 0) this.rtcState = 4;
        return;
      }
      case 3: {
        this.rtcSio = (this.rtcBuf[this.rtcIdx] >> this.rtcBitCount) & 1;
        if (++this.rtcBitCount < 8) return;
        this.rtcBitCount = 0;
        this.rtcIdx++;
        if (--this.rtcBytesLeft <= 0) this.rtcState = 4;
        return;
      }
      default: return;
    }
  }
}
