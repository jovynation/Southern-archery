// ARM7TDMI (ARMv4T) interpreter.
//
// Register r[15] holds the architectural PC value seen by the executing
// instruction (address + 8 in ARM state, + 4 in Thumb state). `this.pc` holds
// the address of the next instruction to fetch.

export const MODE_USR = 0x10;
export const MODE_FIQ = 0x11;
export const MODE_IRQ = 0x12;
export const MODE_SVC = 0x13;
export const MODE_ABT = 0x17;
export const MODE_UND = 0x1b;
export const MODE_SYS = 0x1f;

function bankOf(mode) {
  switch (mode) {
    case MODE_FIQ: return 1;
    case MODE_IRQ: return 2;
    case MODE_SVC: return 3;
    case MODE_ABT: return 4;
    case MODE_UND: return 5;
    default: return 0;
  }
}

function popcount16(x) {
  x = x - ((x >> 1) & 0x5555);
  x = (x & 0x3333) + ((x >> 2) & 0x3333);
  x = (x + (x >> 4)) & 0x0f0f;
  return (x + (x >> 8)) & 0x1f;
}

// Extra cycles for a multiply, based on the significant bytes of the multiplier.
function mulCycles(v) {
  if ((v & 0xffffff00) === 0 || (v | 0xff) === -1) return 1;
  if ((v & 0xffff0000) === 0 || (v | 0xffff) === -1) return 2;
  if ((v & 0xff000000) === 0 || (v | 0xffffff) === -1) return 3;
  return 4;
}

export class CPU {
  constructor(gba) {
    this.gba = gba;
    this.bus = null;
    this.r = new Int32Array(16);
    this.bankSP = new Int32Array(6);
    this.bankLR = new Int32Array(6);
    this.bankSPSR = new Int32Array(6);
    this.fiqHi = new Int32Array(5);
    this.usrHi = new Int32Array(5);
    this.N = 0; this.Z = 0; this.C = 0; this.V = 0;
    this.I = 0; this.F = 0; this.T = 0;
    this.mode = MODE_SYS;
    this.pc = 0;
    this.cycles = 0;
    this.target = 0;
    this.halted = false;
    this.irqLine = false;
    this.mulHi = 0; this.mulLo = 0;
    this.undefinedCount = 0;
    // Idle-loop detection (see idleCheck).
    this.idleTarget = -1;
    this.idleRegs = new Int32Array(16);
    this.idleFlags = 0;
    this.idleHits = 0;
    this.storeSeen = false;
    this.volatileRead = false;
    this.idleSkipping = true;
    this.armTable = new Array(4096);
    this.thumbTable = new Array(1024);
    this.buildArmTable();
    this.buildThumbTable();
  }

  reset() {
    this.r.fill(0);
    this.bankSP.fill(0); this.bankLR.fill(0); this.bankSPSR.fill(0);
    this.fiqHi.fill(0); this.usrHi.fill(0);
    // State left behind by the real BIOS boot sequence.
    this.bankSP[2] = 0x03007fa0; // IRQ
    this.bankSP[3] = 0x03007fe0; // SVC
    this.mode = MODE_SYS;
    this.r[13] = 0x03007f00;
    this.N = this.Z = this.C = this.V = 0;
    this.I = 0; this.F = 0; this.T = 0;
    this.pc = 0x08000000;
    this.r[15] = this.pc + 8;
    this.cycles = 0;
    this.target = 0;
    this.halted = false;
    this.irqLine = false;
  }

  // ---------------------------------------------------------------- state --
  getCPSR() {
    return ((this.N << 31) | (this.Z << 30) | (this.C << 29) | (this.V << 28) |
      (this.I << 7) | (this.F << 6) | (this.T << 5) | this.mode);
  }

  setCPSR(v) {
    let mode = v & 0x1f;
    if (bankOf(mode) === 0 && mode !== MODE_USR && mode !== MODE_SYS) mode = MODE_SYS;
    if (mode !== this.mode) this.switchMode(mode);
    this.N = (v >>> 31) & 1; this.Z = (v >>> 30) & 1;
    this.C = (v >>> 29) & 1; this.V = (v >>> 28) & 1;
    this.I = (v >>> 7) & 1; this.F = (v >>> 6) & 1; this.T = (v >>> 5) & 1;
  }

  switchMode(newMode) {
    const ob = bankOf(this.mode), nb = bankOf(newMode);
    if (ob !== nb) {
      const r = this.r;
      this.bankSP[ob] = r[13]; this.bankLR[ob] = r[14];
      r[13] = this.bankSP[nb]; r[14] = this.bankLR[nb];
      if (ob === 1) {
        for (let i = 0; i < 5; i++) { this.fiqHi[i] = r[8 + i]; r[8 + i] = this.usrHi[i]; }
      } else if (nb === 1) {
        for (let i = 0; i < 5; i++) { this.usrHi[i] = r[8 + i]; r[8 + i] = this.fiqHi[i]; }
      }
    }
    this.mode = newMode;
  }

  getSPSR() {
    const b = bankOf(this.mode);
    return b ? this.bankSPSR[b] : this.getCPSR();
  }

  setSPSR(v) {
    const b = bankOf(this.mode);
    if (b) this.bankSPSR[b] = v;
  }

  cond(c) {
    switch (c) {
      case 0x0: return this.Z === 1;
      case 0x1: return this.Z === 0;
      case 0x2: return this.C === 1;
      case 0x3: return this.C === 0;
      case 0x4: return this.N === 1;
      case 0x5: return this.N === 0;
      case 0x6: return this.V === 1;
      case 0x7: return this.V === 0;
      case 0x8: return this.C === 1 && this.Z === 0;
      case 0x9: return this.C === 0 || this.Z === 1;
      case 0xa: return this.N === this.V;
      case 0xb: return this.N !== this.V;
      case 0xc: return this.Z === 0 && this.N === this.V;
      case 0xd: return this.Z === 1 || this.N !== this.V;
      case 0xe: return true;
      default: return false;
    }
  }

  // ------------------------------------------------------------ execution --
  run(target) {
    this.target = target;
    const bus = this.bus;
    const r = this.r;
    const armTable = this.armTable, thumbTable = this.thumbTable;
    while (this.cycles < this.target) {
      if (this.halted) { this.cycles = this.target; break; }
      if (this.irqLine && this.I === 0) this.irq();
      const pc = this.pc;
      if (this.T) {
        const op = bus.fetch16(pc);
        this.pc = pc + 2;
        r[15] = pc + 4;
        thumbTable[op >>> 6](op);
      } else {
        const op = bus.fetch32(pc);
        this.pc = pc + 4;
        r[15] = pc + 8;
        const c = op >>> 28;
        if (c === 0xe || this.cond(c)) armTable[((op >>> 16) & 0xff0) | ((op >>> 4) & 0xf)](op);
      }
    }
  }

  irq() {
    const cpsr = this.getCPSR();
    this.switchMode(MODE_IRQ);
    this.bankSPSR[2] = cpsr;
    this.r[14] = this.pc + 4;
    this.T = 0;
    this.I = 1;
    this.pc = 0x18;
    this.cycles += 3;
  }

  undefinedInstr(op) {
    this.undefinedCount++;
    if (this.undefinedCount < 8 && this.gba.log) {
      this.gba.log(`undefined instruction ${(op >>> 0).toString(16)} at ${((this.pc - (this.T ? 2 : 4)) >>> 0).toString(16)}`);
    }
    const cpsr = this.getCPSR();
    this.switchMode(MODE_UND);
    this.bankSPSR[5] = cpsr;
    this.r[14] = this.pc;
    this.T = 0;
    this.I = 1;
    this.pc = 0x04;
  }

  swi(n) {
    this.cycles += 3;
    this.gba.hle.swi(n);
  }

  // Called on short backward branches. If the loop body made no stores, read
  // no free-running counters, and left every register unchanged since the
  // last time through, it cannot make progress until an interrupt, DMA or
  // timer event changes memory, so jump straight to the next scheduled event.
  idleCheck(target) {
    const r = this.r, s = this.idleRegs;
    const flags = (this.N << 3) | (this.Z << 2) | (this.C << 1) | this.V;
    let idle = this.idleSkipping && target === this.idleTarget && !this.storeSeen && !this.volatileRead && flags === this.idleFlags;
    if (idle) {
      for (let i = 0; i < 15; i++) if (s[i] !== r[i]) { idle = false; break; }
    }
    this.storeSeen = false;
    this.volatileRead = false;
    if (idle) {
      if (++this.idleHits >= 2 && this.cycles < this.target) this.cycles = this.target;
      return;
    }
    this.idleTarget = target;
    s.set(r);
    this.idleFlags = flags;
    this.idleHits = 0;
  }

  branchTo(addr) {
    this.pc = this.T ? (addr & ~1) >>> 0 : (addr & ~3) >>> 0;
    this.cycles += 2;
  }

  branchThumb(addr) {
    this.pc = (addr & ~1) >>> 0;
    this.cycles += 2;
  }

  // ------------------------------------------------------------- flags ----
  addFlags(a, b, res) {
    this.N = res >>> 31;
    this.Z = res === 0 ? 1 : 0;
    this.C = (a >>> 0) + (b >>> 0) > 0xffffffff ? 1 : 0;
    this.V = (~(a ^ b) & (a ^ res)) >>> 31;
  }

  subFlags(a, b, res) {
    this.N = res >>> 31;
    this.Z = res === 0 ? 1 : 0;
    this.C = (a >>> 0) >= (b >>> 0) ? 1 : 0;
    this.V = ((a ^ b) & (a ^ res)) >>> 31;
  }

  adcFlags(a, b, c, res) {
    this.N = res >>> 31;
    this.Z = res === 0 ? 1 : 0;
    this.C = (a >>> 0) + (b >>> 0) + c > 0xffffffff ? 1 : 0;
    this.V = (~(a ^ b) & (a ^ res)) >>> 31;
  }

  sbcFlags(a, b, c, res) {
    this.N = res >>> 31;
    this.Z = res === 0 ? 1 : 0;
    this.C = (a >>> 0) >= (b >>> 0) + (1 - c) ? 1 : 0;
    this.V = ((a ^ b) & (a ^ res)) >>> 31;
  }

  // 32x32 -> 64 multiply. Result in this.mulHi / this.mulLo (as uint32).
  mul64(a, b, signed) {
    const au = a >>> 0, bu = b >>> 0;
    const aL = au & 0xffff, aH = au >>> 16, bL = bu & 0xffff, bH = bu >>> 16;
    const ll = aL * bL, lh = aL * bH, hl = aH * bL, hh = aH * bH;
    const mid = lh + hl;
    const midLo = mid % 65536, midHi = Math.floor(mid / 65536);
    let lo = ll + midLo * 65536;
    let carry = 0;
    if (lo >= 4294967296) { lo -= 4294967296; carry = 1; }
    let hi = hh + midHi + carry;
    if (signed) {
      if (a < 0) hi -= bu;
      if (b < 0) hi -= au;
    }
    this.mulLo = lo >>> 0;
    this.mulHi = hi >>> 0;
  }

  // ------------------------------------------------------------ ARM table --
  buildArmTable() {
    const t = this.armTable;
    for (let i = 0; i < 4096; i++) {
      const hi = i >> 4, lo = i & 0xf;
      let h;
      if (hi === 0x12 && lo === 0x1) h = (op) => this.armBX(op);
      else if ((hi & 0xfc) === 0x00 && lo === 0x9) h = (op) => this.armMUL(op);
      else if ((hi & 0xf8) === 0x08 && lo === 0x9) h = (op) => this.armMULL(op);
      else if ((hi & 0xfb) === 0x10 && lo === 0x9) h = (op) => this.armSWP(op);
      else if ((hi & 0xe0) === 0x00 && (lo & 0x9) === 0x9) h = (op) => this.armHalf(op);
      else if ((hi & 0xfb) === 0x10 && lo === 0x0) h = (op) => this.armMRS(op);
      else if ((hi & 0xfb) === 0x12 && lo === 0x0) h = (op) => this.armMSR(op);
      else if ((hi & 0xfb) === 0x32) h = (op) => this.armMSR(op);
      else if ((hi & 0xf9) === 0x10) h = (op) => this.undefinedInstr(op); // TST/TEQ/CMP/CMN without S
      else if ((hi & 0xf9) === 0x30) h = (op) => this.undefinedInstr(op);
      else if ((hi & 0xc0) === 0x00) h = (op) => this.armDataProc(op);
      else if ((hi & 0xe0) === 0x60 && (lo & 1)) h = (op) => this.undefinedInstr(op);
      else if ((hi & 0xc0) === 0x40) h = (op) => this.armSDT(op);
      else if ((hi & 0xe0) === 0x80) h = (op) => this.armBlock(op);
      else if ((hi & 0xe0) === 0xa0) h = (op) => this.armB(op);
      else if ((hi & 0xf0) === 0xf0) h = (op) => this.swi((op >>> 16) & 0xff);
      else h = (op) => this.undefinedInstr(op);
      t[i] = h;
    }
  }

  armB(op) {
    const off = (op << 8) >> 6;
    if (op & 0x01000000) this.r[14] = this.pc;
    else if (off < 0 && off >= -64) this.idleCheck(((this.r[15] + off) & ~3) >>> 0);
    this.pc = ((this.r[15] + off) & ~3) >>> 0;
    this.cycles += 2;
  }

  armBX(op) {
    const v = this.r[op & 0xf];
    if (v & 1) { this.T = 1; this.pc = (v & ~1) >>> 0; }
    else { this.T = 0; this.pc = (v & ~3) >>> 0; }
    this.cycles += 2;
  }

  armDataProc(op) {
    const r = this.r;
    const opcode = (op >>> 21) & 0xf;
    const s = op & 0x100000;
    const rd = (op >>> 12) & 0xf;
    const rnIdx = (op >>> 16) & 0xf;
    let rn, op2, sc = this.C;
    if (op & 0x2000000) {
      const imm = op & 0xff, rot = (op >>> 7) & 0x1e;
      if (rot) { op2 = (imm >>> rot) | (imm << (32 - rot)); sc = op2 >>> 31; }
      else op2 = imm;
      rn = r[rnIdx];
    } else {
      const rmIdx = op & 0xf;
      const type = (op >>> 5) & 3;
      if (op & 0x10) {
        this.cycles++;
        const amt = r[(op >>> 8) & 0xf] & 0xff;
        const v = rmIdx === 15 ? r[15] + 4 : r[rmIdx];
        rn = rnIdx === 15 ? r[15] + 4 : r[rnIdx];
        if (amt === 0) op2 = v;
        else {
          switch (type) {
            case 0:
              if (amt < 32) { sc = (v >>> (32 - amt)) & 1; op2 = v << amt; }
              else if (amt === 32) { sc = v & 1; op2 = 0; }
              else { sc = 0; op2 = 0; }
              break;
            case 1:
              if (amt < 32) { sc = (v >>> (amt - 1)) & 1; op2 = v >>> amt; }
              else if (amt === 32) { sc = v >>> 31; op2 = 0; }
              else { sc = 0; op2 = 0; }
              break;
            case 2:
              if (amt < 32) { sc = (v >> (amt - 1)) & 1; op2 = v >> amt; }
              else { sc = v >>> 31; op2 = v >> 31; }
              break;
            default: {
              const a = amt & 31;
              if (a === 0) { sc = v >>> 31; op2 = v; }
              else { sc = (v >>> (a - 1)) & 1; op2 = (v >>> a) | (v << (32 - a)); }
            }
          }
        }
      } else {
        const amt = (op >>> 7) & 0x1f;
        const v = r[rmIdx];
        rn = r[rnIdx];
        switch (type) {
          case 0:
            if (amt) { sc = (v >>> (32 - amt)) & 1; op2 = v << amt; } else op2 = v;
            break;
          case 1:
            if (amt) { sc = (v >>> (amt - 1)) & 1; op2 = v >>> amt; } else { sc = v >>> 31; op2 = 0; }
            break;
          case 2:
            if (amt) { sc = (v >> (amt - 1)) & 1; op2 = v >> amt; } else { sc = v >>> 31; op2 = v >> 31; }
            break;
          default:
            if (amt) { sc = (v >>> (amt - 1)) & 1; op2 = (v >>> amt) | (v << (32 - amt)); }
            else { sc = v & 1; op2 = (this.C << 31) | (v >>> 1); }
        }
      }
    }

    let res;
    const setFlags = s && rd !== 15;
    switch (opcode) {
      case 0x0: res = rn & op2; if (setFlags) this.logic(res, sc); break;
      case 0x1: res = rn ^ op2; if (setFlags) this.logic(res, sc); break;
      case 0x2: res = (rn - op2) | 0; if (setFlags) this.subFlags(rn, op2, res); break;
      case 0x3: res = (op2 - rn) | 0; if (setFlags) this.subFlags(op2, rn, res); break;
      case 0x4: res = (rn + op2) | 0; if (setFlags) this.addFlags(rn, op2, res); break;
      case 0x5: { const c = this.C; res = (rn + op2 + c) | 0; if (setFlags) this.adcFlags(rn, op2, c, res); break; }
      case 0x6: { const c = this.C; res = (rn - op2 - (1 - c)) | 0; if (setFlags) this.sbcFlags(rn, op2, c, res); break; }
      case 0x7: { const c = this.C; res = (op2 - rn - (1 - c)) | 0; if (setFlags) this.sbcFlags(op2, rn, c, res); break; }
      case 0x8: this.logic(rn & op2, sc); if (rd === 15 && s) this.setCPSR(this.getSPSR()); return;
      case 0x9: this.logic(rn ^ op2, sc); if (rd === 15 && s) this.setCPSR(this.getSPSR()); return;
      case 0xa: this.subFlags(rn, op2, (rn - op2) | 0); if (rd === 15 && s) this.setCPSR(this.getSPSR()); return;
      case 0xb: this.addFlags(rn, op2, (rn + op2) | 0); if (rd === 15 && s) this.setCPSR(this.getSPSR()); return;
      case 0xc: res = rn | op2; if (setFlags) this.logic(res, sc); break;
      case 0xd: res = op2 | 0; if (setFlags) this.logic(res, sc); break;
      case 0xe: res = rn & ~op2; if (setFlags) this.logic(res, sc); break;
      default: res = ~op2; if (setFlags) this.logic(res, sc); break;
    }
    if (rd === 15) {
      if (s) this.setCPSR(this.getSPSR());
      this.branchTo(res);
    } else {
      r[rd] = res;
    }
  }

  logic(res, sc) {
    this.N = res >>> 31;
    this.Z = res === 0 ? 1 : 0;
    this.C = sc;
  }

  armMRS(op) {
    this.r[(op >>> 12) & 0xf] = (op & 0x400000) ? this.getSPSR() : this.getCPSR();
  }

  armMSR(op) {
    let val;
    if (op & 0x2000000) {
      const imm = op & 0xff, rot = (op >>> 7) & 0x1e;
      val = rot ? (imm >>> rot) | (imm << (32 - rot)) : imm;
    } else {
      val = this.r[op & 0xf];
    }
    let mask = 0;
    if (op & 0x80000) mask |= 0xff000000;
    if (op & 0x40000) mask |= 0x00ff0000;
    if (op & 0x20000) mask |= 0x0000ff00;
    if (op & 0x10000) mask |= 0x000000ff;
    if (op & 0x400000) {
      const b = bankOf(this.mode);
      if (b) this.bankSPSR[b] = (this.bankSPSR[b] & ~mask) | (val & mask);
    } else {
      if (this.mode === MODE_USR) mask &= 0xff000000;
      const cur = this.getCPSR();
      let nv = (cur & ~mask) | (val & mask);
      nv = (nv & ~0x20) | (cur & 0x20); // T bit is not writable via MSR
      this.setCPSR(nv);
    }
  }

  armMUL(op) {
    const r = this.r;
    const rd = (op >>> 16) & 0xf, rn = (op >>> 12) & 0xf, rs = (op >>> 8) & 0xf, rm = op & 0xf;
    const sv = r[rs];
    let res = Math.imul(r[rm], sv);
    this.cycles += mulCycles(sv);
    if (op & 0x200000) { res = (res + r[rn]) | 0; this.cycles++; }
    r[rd] = res;
    if (op & 0x100000) { this.N = res >>> 31; this.Z = res === 0 ? 1 : 0; }
  }

  armMULL(op) {
    const r = this.r;
    const rdHi = (op >>> 16) & 0xf, rdLo = (op >>> 12) & 0xf, rs = (op >>> 8) & 0xf, rm = op & 0xf;
    const signed = (op & 0x400000) !== 0;
    const sv = r[rs];
    this.mul64(r[rm], sv, signed);
    let lo = this.mulLo, hi = this.mulHi;
    this.cycles += mulCycles(sv) + 1;
    if (op & 0x200000) {
      const accLo = r[rdLo] >>> 0, accHi = r[rdHi] >>> 0;
      let nlo = lo + accLo, carry = 0;
      if (nlo >= 4294967296) { nlo -= 4294967296; carry = 1; }
      lo = nlo;
      hi = (hi + accHi + carry) >>> 0;
      this.cycles++;
    }
    r[rdLo] = lo;
    r[rdHi] = hi;
    if (op & 0x100000) {
      this.N = hi >>> 31;
      this.Z = (hi === 0 && lo === 0) ? 1 : 0;
    }
  }

  armSWP(op) {
    const r = this.r, bus = this.bus;
    const addr = r[(op >>> 16) & 0xf], rd = (op >>> 12) & 0xf, rm = op & 0xf;
    if (op & 0x400000) {
      const t = bus.read8(addr);
      bus.write8(addr, r[rm] & 0xff);
      r[rd] = t;
    } else {
      let t = bus.read32(addr);
      const rot = (addr & 3) << 3;
      if (rot) t = (t >>> rot) | (t << (32 - rot));
      bus.write32(addr, r[rm]);
      r[rd] = t;
    }
    this.cycles++;
  }

  armSDT(op) {
    const r = this.r, bus = this.bus;
    const rnIdx = (op >>> 16) & 0xf, rdIdx = (op >>> 12) & 0xf;
    let off;
    if (op & 0x2000000) {
      const v = r[op & 0xf], amt = (op >>> 7) & 0x1f;
      switch ((op >>> 5) & 3) {
        case 0: off = v << amt; break;
        case 1: off = amt ? v >>> amt : 0; break;
        case 2: off = amt ? v >> amt : v >> 31; break;
        default: off = amt ? (v >>> amt) | (v << (32 - amt)) : (this.C << 31) | (v >>> 1);
      }
    } else {
      off = op & 0xfff;
    }
    const base = r[rnIdx];
    const offBase = (op & 0x800000) ? (base + off) | 0 : (base - off) | 0;
    const pre = op & 0x1000000;
    const addr = pre ? offBase : base;
    const wb = !pre || (op & 0x200000);
    if (op & 0x100000) {
      let val;
      if (op & 0x400000) val = bus.read8(addr);
      else {
        val = bus.read32(addr);
        const rot = (addr & 3) << 3;
        if (rot) val = (val >>> rot) | (val << (32 - rot));
      }
      this.cycles++;
      if (wb && rnIdx !== 15) r[rnIdx] = offBase;
      if (rdIdx === 15) this.branchTo(val);
      else r[rdIdx] = val;
    } else {
      const val = rdIdx === 15 ? r[15] + 4 : r[rdIdx];
      if (op & 0x400000) bus.write8(addr, val & 0xff);
      else bus.write32(addr, val);
      if (wb && rnIdx !== 15) r[rnIdx] = offBase;
    }
  }

  armHalf(op) {
    const r = this.r, bus = this.bus;
    const rnIdx = (op >>> 16) & 0xf, rdIdx = (op >>> 12) & 0xf;
    const off = (op & 0x400000) ? (((op >>> 4) & 0xf0) | (op & 0xf)) : r[op & 0xf];
    const base = r[rnIdx];
    const offBase = (op & 0x800000) ? (base + off) | 0 : (base - off) | 0;
    const pre = op & 0x1000000;
    const addr = pre ? offBase : base;
    const wb = !pre || (op & 0x200000);
    const sh = (op >>> 5) & 3;
    if (op & 0x100000) {
      let val;
      if (sh === 1) {
        val = bus.read16(addr);
        if (addr & 1) val = (val >>> 8) | (val << 24);
      } else if (sh === 2) {
        val = (bus.read8(addr) << 24) >> 24;
      } else {
        if (addr & 1) val = (bus.read8(addr) << 24) >> 24;
        else val = (bus.read16(addr) << 16) >> 16;
      }
      this.cycles++;
      if (wb && rnIdx !== 15) r[rnIdx] = offBase;
      if (rdIdx === 15) this.branchTo(val);
      else r[rdIdx] = val;
    } else if (sh === 1) {
      const val = rdIdx === 15 ? r[15] + 4 : r[rdIdx];
      bus.write16(addr, val & 0xffff);
      if (wb && rnIdx !== 15) r[rnIdx] = offBase;
    }
  }

  armBlock(op) {
    const r = this.r, bus = this.bus;
    const rnIdx = (op >>> 16) & 0xf;
    let list = op & 0xffff;
    const load = op & 0x100000, wb = op & 0x200000, sBit = op & 0x400000;
    const up = op & 0x800000, pre = op & 0x1000000;
    const base = r[rnIdx];
    let size;
    if (list === 0) { list = 0x8000; size = 0x40; }
    else size = popcount16(list) * 4;
    let addr, newBase;
    if (up) { newBase = (base + size) | 0; addr = pre ? base + 4 : base; }
    else { newBase = (base - size) | 0; addr = pre ? newBase : newBase + 4; }
    const userBank = sBit && (!load || !(list & 0x8000));
    const oldMode = this.mode;
    if (userBank) this.switchMode(MODE_USR);
    if (load) {
      if (wb) r[rnIdx] = newBase;
      let pcVal = 0;
      for (let i = 0; i < 16; i++) {
        if (list & (1 << i)) {
          const v = bus.read32(addr);
          addr += 4;
          if (i === 15) pcVal = v; else r[i] = v;
        }
      }
      this.cycles++;
      if (userBank) this.switchMode(oldMode);
      if (list & 0x8000) {
        if (sBit) this.setCPSR(this.getSPSR());
        this.branchTo(pcVal);
      }
    } else {
      let first = true;
      for (let i = 0; i < 16; i++) {
        if (list & (1 << i)) {
          let v;
          if (i === 15) v = r[15] + 4;
          else if (i === rnIdx) v = first ? base : newBase;
          else v = r[i];
          bus.write32(addr, v);
          addr += 4;
          first = false;
        }
      }
      if (wb) r[rnIdx] = newBase;
      if (userBank) this.switchMode(oldMode);
    }
  }

  // ---------------------------------------------------------- Thumb table --
  buildThumbTable() {
    const t = this.thumbTable;
    for (let i = 0; i < 1024; i++) {
      const op = i << 6;
      let h;
      if ((op & 0xf800) === 0x1800) h = (o) => this.tAddSub(o);
      else if ((op & 0xe000) === 0x0000) h = (o) => this.tShift(o);
      else if ((op & 0xe000) === 0x2000) h = (o) => this.tImm(o);
      else if ((op & 0xfc00) === 0x4000) h = (o) => this.tALU(o);
      else if ((op & 0xfc00) === 0x4400) h = (o) => this.tHiReg(o);
      else if ((op & 0xf800) === 0x4800) h = (o) => this.tLdrPC(o);
      else if ((op & 0xf200) === 0x5000) h = (o) => this.tLdStReg(o);
      else if ((op & 0xf200) === 0x5200) h = (o) => this.tLdStSH(o);
      else if ((op & 0xe000) === 0x6000) h = (o) => this.tLdStImm(o);
      else if ((op & 0xf000) === 0x8000) h = (o) => this.tLdStH(o);
      else if ((op & 0xf000) === 0x9000) h = (o) => this.tLdStSP(o);
      else if ((op & 0xf000) === 0xa000) h = (o) => this.tAddr(o);
      else if ((op & 0xff00) === 0xb000) h = (o) => this.tAddSP(o);
      else if ((op & 0xf600) === 0xb400) h = (o) => this.tPushPop(o);
      else if ((op & 0xf000) === 0xc000) h = (o) => this.tLdmStm(o);
      else if ((op & 0xff00) === 0xdf00) h = (o) => this.swi(o & 0xff);
      else if ((op & 0xff00) === 0xde00) h = (o) => this.undefinedInstr(o);
      else if ((op & 0xf000) === 0xd000) h = (o) => this.tBcond(o);
      else if ((op & 0xf800) === 0xe000) h = (o) => this.tB(o);
      else if ((op & 0xf000) === 0xf000) h = (o) => this.tBL(o);
      else h = (o) => this.undefinedInstr(o);
      t[i] = h;
    }
  }

  tShift(op) {
    const r = this.r;
    let v = r[(op >>> 3) & 7];
    const amt = (op >>> 6) & 31;
    switch ((op >>> 11) & 3) {
      case 0:
        if (amt) { this.C = (v >>> (32 - amt)) & 1; v <<= amt; }
        break;
      case 1:
        if (amt) { this.C = (v >>> (amt - 1)) & 1; v = v >>> amt; }
        else { this.C = v >>> 31; v = 0; }
        break;
      default:
        if (amt) { this.C = (v >> (amt - 1)) & 1; v >>= amt; }
        else { this.C = v >>> 31; v >>= 31; }
        break;
    }
    v |= 0;
    r[op & 7] = v;
    this.N = v >>> 31;
    this.Z = v === 0 ? 1 : 0;
  }

  tAddSub(op) {
    const r = this.r;
    const a = r[(op >>> 3) & 7];
    const b = (op & 0x400) ? (op >>> 6) & 7 : r[(op >>> 6) & 7];
    let res;
    if (op & 0x200) { res = (a - b) | 0; this.subFlags(a, b, res); }
    else { res = (a + b) | 0; this.addFlags(a, b, res); }
    r[op & 7] = res;
  }

  tImm(op) {
    const r = this.r;
    const rd = (op >>> 8) & 7, imm = op & 0xff;
    const a = r[rd];
    switch ((op >>> 11) & 3) {
      case 0: r[rd] = imm; this.N = 0; this.Z = imm === 0 ? 1 : 0; break;
      case 1: this.subFlags(a, imm, (a - imm) | 0); break;
      case 2: { const res = (a + imm) | 0; this.addFlags(a, imm, res); r[rd] = res; break; }
      default: { const res = (a - imm) | 0; this.subFlags(a, imm, res); r[rd] = res; break; }
    }
  }

  tALU(op) {
    const r = this.r;
    const rd = op & 7;
    const a = r[rd], b = r[(op >>> 3) & 7];
    let res;
    switch ((op >>> 6) & 0xf) {
      case 0x0: res = a & b; r[rd] = res; break;
      case 0x1: res = a ^ b; r[rd] = res; break;
      case 0x2: { // LSL
        const amt = b & 0xff;
        res = a;
        if (amt) {
          if (amt < 32) { this.C = (a >>> (32 - amt)) & 1; res = a << amt; }
          else if (amt === 32) { this.C = a & 1; res = 0; }
          else { this.C = 0; res = 0; }
        }
        r[rd] = res; this.cycles++;
        break;
      }
      case 0x3: { // LSR
        const amt = b & 0xff;
        res = a;
        if (amt) {
          if (amt < 32) { this.C = (a >>> (amt - 1)) & 1; res = (a >>> amt) | 0; }
          else if (amt === 32) { this.C = a >>> 31; res = 0; }
          else { this.C = 0; res = 0; }
        }
        r[rd] = res; this.cycles++;
        break;
      }
      case 0x4: { // ASR
        const amt = b & 0xff;
        res = a;
        if (amt) {
          if (amt < 32) { this.C = (a >> (amt - 1)) & 1; res = a >> amt; }
          else { this.C = a >>> 31; res = a >> 31; }
        }
        r[rd] = res; this.cycles++;
        break;
      }
      case 0x5: { const c = this.C; res = (a + b + c) | 0; this.adcFlags(a, b, c, res); r[rd] = res; return; }
      case 0x6: { const c = this.C; res = (a - b - (1 - c)) | 0; this.sbcFlags(a, b, c, res); r[rd] = res; return; }
      case 0x7: { // ROR
        const amt = b & 0xff;
        res = a;
        if (amt) {
          const s = amt & 31;
          if (s === 0) this.C = a >>> 31;
          else { this.C = (a >>> (s - 1)) & 1; res = (a >>> s) | (a << (32 - s)); }
        }
        r[rd] = res; this.cycles++;
        break;
      }
      case 0x8: res = a & b; break; // TST
      case 0x9: res = (0 - b) | 0; this.subFlags(0, b, res); r[rd] = res; return; // NEG
      case 0xa: this.subFlags(a, b, (a - b) | 0); return; // CMP
      case 0xb: this.addFlags(a, b, (a + b) | 0); return; // CMN
      case 0xc: res = a | b; r[rd] = res; break;
      case 0xd: res = Math.imul(a, b); r[rd] = res; this.cycles += mulCycles(a); break;
      case 0xe: res = a & ~b; r[rd] = res; break;
      default: res = ~b; r[rd] = res; break;
    }
    this.N = res >>> 31;
    this.Z = res === 0 ? 1 : 0;
  }

  tHiReg(op) {
    const r = this.r;
    const rd = (op & 7) | ((op >>> 4) & 8);
    const v = r[(op >>> 3) & 0xf];
    switch ((op >>> 8) & 3) {
      case 0: {
        const res = (r[rd] + v) | 0;
        if (rd === 15) this.branchThumb(res); else r[rd] = res;
        break;
      }
      case 1: { const a = r[rd]; this.subFlags(a, v, (a - v) | 0); break; }
      case 2:
        if (rd === 15) this.branchThumb(v); else r[rd] = v;
        break;
      default:
        if (v & 1) this.pc = (v & ~1) >>> 0;
        else { this.T = 0; this.pc = (v & ~3) >>> 0; }
        this.cycles += 2;
        break;
    }
  }

  tLdrPC(op) {
    const addr = (this.r[15] & ~2) + ((op & 0xff) << 2);
    this.r[(op >>> 8) & 7] = this.bus.read32(addr);
    this.cycles++;
  }

  ldrRot(addr) {
    let v = this.bus.read32(addr);
    const rot = (addr & 3) << 3;
    if (rot) v = (v >>> rot) | (v << (32 - rot));
    return v;
  }

  tLdStReg(op) {
    const r = this.r, bus = this.bus;
    const rd = op & 7;
    const addr = (r[(op >>> 3) & 7] + r[(op >>> 6) & 7]) | 0;
    switch ((op >>> 10) & 3) {
      case 0: bus.write32(addr, r[rd]); break;
      case 1: bus.write8(addr, r[rd] & 0xff); break;
      case 2: r[rd] = this.ldrRot(addr); this.cycles++; break;
      default: r[rd] = bus.read8(addr); this.cycles++; break;
    }
  }

  tLdStSH(op) {
    const r = this.r, bus = this.bus;
    const rd = op & 7;
    const addr = (r[(op >>> 3) & 7] + r[(op >>> 6) & 7]) | 0;
    switch ((op >>> 10) & 3) {
      case 0: bus.write16(addr, r[rd] & 0xffff); break;
      case 1: r[rd] = (bus.read8(addr) << 24) >> 24; this.cycles++; break;
      case 2: {
        let v = bus.read16(addr);
        if (addr & 1) v = (v >>> 8) | (v << 24);
        r[rd] = v; this.cycles++;
        break;
      }
      default:
        if (addr & 1) r[rd] = (bus.read8(addr) << 24) >> 24;
        else r[rd] = (bus.read16(addr) << 16) >> 16;
        this.cycles++;
        break;
    }
  }

  tLdStImm(op) {
    const r = this.r, bus = this.bus;
    const rd = op & 7, base = r[(op >>> 3) & 7], imm = (op >>> 6) & 31;
    switch ((op >>> 11) & 3) {
      case 0: bus.write32((base + (imm << 2)) & ~3, r[rd]); break;
      case 1: r[rd] = this.ldrRot((base + (imm << 2)) | 0); this.cycles++; break;
      case 2: bus.write8((base + imm) | 0, r[rd] & 0xff); break;
      default: r[rd] = bus.read8((base + imm) | 0); this.cycles++; break;
    }
  }

  tLdStH(op) {
    const r = this.r, bus = this.bus;
    const rd = op & 7;
    const addr = (r[(op >>> 3) & 7] + (((op >>> 6) & 31) << 1)) | 0;
    if (op & 0x800) {
      let v = bus.read16(addr);
      if (addr & 1) v = (v >>> 8) | (v << 24);
      r[rd] = v; this.cycles++;
    } else {
      bus.write16(addr, r[rd] & 0xffff);
    }
  }

  tLdStSP(op) {
    const r = this.r;
    const rd = (op >>> 8) & 7;
    const addr = (r[13] + ((op & 0xff) << 2)) | 0;
    if (op & 0x800) { r[rd] = this.ldrRot(addr); this.cycles++; }
    else this.bus.write32(addr, r[rd]);
  }

  tAddr(op) {
    const r = this.r;
    const imm = (op & 0xff) << 2;
    r[(op >>> 8) & 7] = (op & 0x800) ? (r[13] + imm) | 0 : ((r[15] & ~2) + imm) | 0;
  }

  tAddSP(op) {
    const imm = (op & 0x7f) << 2;
    this.r[13] = (op & 0x80) ? (this.r[13] - imm) | 0 : (this.r[13] + imm) | 0;
  }

  tPushPop(op) {
    const r = this.r, bus = this.bus;
    const list = op & 0xff, R = op & 0x100;
    if (op & 0x800) {
      let addr = r[13];
      if (!list && !R) {
        const v = bus.read32(addr);
        r[13] = (addr + 0x40) | 0;
        this.branchThumb(v);
        return;
      }
      for (let i = 0; i < 8; i++) {
        if (list & (1 << i)) { r[i] = bus.read32(addr); addr += 4; }
      }
      this.cycles++;
      if (R) {
        const v = bus.read32(addr);
        addr += 4;
        r[13] = addr | 0;
        this.branchThumb(v);
      } else {
        r[13] = addr | 0;
      }
    } else {
      if (!list && !R) {
        const addr = (r[13] - 0x40) | 0;
        bus.write32(addr, r[15] + 2);
        r[13] = addr;
        return;
      }
      const count = popcount16(list) + (R ? 1 : 0);
      let addr = (r[13] - count * 4) | 0;
      r[13] = addr;
      for (let i = 0; i < 8; i++) {
        if (list & (1 << i)) { bus.write32(addr, r[i]); addr += 4; }
      }
      if (R) bus.write32(addr, r[14]);
    }
  }

  tLdmStm(op) {
    const r = this.r, bus = this.bus;
    const rb = (op >>> 8) & 7;
    const list = op & 0xff;
    let addr = r[rb];
    if (!list) {
      if (op & 0x800) {
        const v = bus.read32(addr);
        r[rb] = (addr + 0x40) | 0;
        this.branchThumb(v);
      } else {
        bus.write32(addr, r[15] + 2);
        r[rb] = (addr + 0x40) | 0;
      }
      return;
    }
    if (op & 0x800) {
      for (let i = 0; i < 8; i++) {
        if (list & (1 << i)) { r[i] = bus.read32(addr); addr += 4; }
      }
      this.cycles++;
      if (!(list & (1 << rb))) r[rb] = addr | 0;
    } else {
      const newBase = (addr + popcount16(list) * 4) | 0;
      let first = true;
      for (let i = 0; i < 8; i++) {
        if (list & (1 << i)) {
          bus.write32(addr, i === rb ? (first ? r[rb] : newBase) : r[i]);
          addr += 4;
          first = false;
        }
      }
      r[rb] = newBase;
    }
  }

  tBcond(op) {
    if (this.cond((op >>> 8) & 0xf)) {
      const off = ((op & 0xff) << 24) >> 23;
      const target = ((this.r[15] + off) & ~1) >>> 0;
      if (off < 0 && off >= -32) this.idleCheck(target);
      this.pc = target;
      this.cycles += 2;
    }
  }

  tB(op) {
    const off = ((op & 0x7ff) << 21) >> 20;
    const target = ((this.r[15] + off) & ~1) >>> 0;
    if (off < 0 && off >= -32) this.idleCheck(target);
    this.pc = target;
    this.cycles += 2;
  }

  tBL(op) {
    const r = this.r;
    if (op & 0x800) {
      const next = this.pc;
      const target = (r[14] + ((op & 0x7ff) << 1)) | 0;
      r[14] = next | 1;
      this.branchThumb(target);
    } else {
      r[14] = (r[15] + (((op & 0x7ff) << 21) >> 9)) | 0;
    }
  }
}
