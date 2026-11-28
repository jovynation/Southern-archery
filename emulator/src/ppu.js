// Scanline renderer: text/affine/bitmap backgrounds, sprites, windows, blending.

export const IRQ_VBLANK = 1, IRQ_HBLANK = 2, IRQ_VCOUNT = 4;

const HDRAW = 1006;
const LINE = 1232;

const OBJ_W = [8, 16, 32, 64, 16, 32, 32, 64, 8, 8, 16, 32, 0, 0, 0, 0];
const OBJ_H = [8, 16, 32, 64, 8, 8, 16, 32, 16, 32, 32, 64, 0, 0, 0, 0];

function s16(v) { return (v << 16) >> 16; }

function blendAlpha(a, b, eva, evb) {
  let r = ((a & 31) * eva + (b & 31) * evb) >> 4;
  let g = (((a >> 5) & 31) * eva + ((b >> 5) & 31) * evb) >> 4;
  let bl = (((a >> 10) & 31) * eva + ((b >> 10) & 31) * evb) >> 4;
  if (r > 31) r = 31;
  if (g > 31) g = 31;
  if (bl > 31) bl = 31;
  return r | (g << 5) | (bl << 10);
}

function brighten(a, evy) {
  let r = a & 31, g = (a >> 5) & 31, b = (a >> 10) & 31;
  r += ((31 - r) * evy) >> 4;
  g += ((31 - g) * evy) >> 4;
  b += ((31 - b) * evy) >> 4;
  return r | (g << 5) | (b << 10);
}

function darken(a, evy) {
  let r = a & 31, g = (a >> 5) & 31, b = (a >> 10) & 31;
  r -= (r * evy) >> 4;
  g -= (g * evy) >> 4;
  b -= (b * evy) >> 4;
  return r | (g << 5) | (b << 10);
}

export class PPU {
  constructor(gba) {
    this.gba = gba;
    this.bus = gba.bus;
    this.frame = new Uint32Array(240 * 160);
    this.lut = new Uint32Array(32768);
    for (let c = 0; c < 32768; c++) {
      const r = c & 31, g = (c >> 5) & 31, b = (c >> 10) & 31;
      this.lut[c] = (0xff000000 | (((b << 3) | (b >> 2)) << 16) | (((g << 3) | (g >> 2)) << 8) | ((r << 3) | (r >> 2))) >>> 0;
    }
    this.bg = [new Int32Array(240), new Int32Array(240), new Int32Array(240), new Int32Array(240)];
    this.objColor = new Int32Array(240);
    this.objPrio = new Uint8Array(240);
    this.objSemi = new Uint8Array(240);
    this.objWin = new Uint8Array(240);
    this.win = new Uint8Array(240);
    this.affX = new Int32Array(2);
    this.affY = new Int32Array(2);
    this.order = new Int32Array(4);
    this.tileBuf = new Int32Array(31 * 8 + 8);
    this.emptyLine = new Int32Array(240).fill(-1);
    this.anySemi = false;
    this.reset();
  }

  reset() {
    this.vcount = 0;
    this.dispstat = 0;
    this.hblank = false;
    this.next = HDRAW;
    this.affX.fill(0); this.affY.fill(0);
    this.frame.fill(0xff000000);
    this.frameCount = 0;
  }

  readDispstat() { return this.dispstat; }
  writeDispstat(v) { this.dispstat = (this.dispstat & 7) | (v & 0xff38); }

  // Called with the BG2X/Y or BG3X/Y registers just written.
  latchAffine(n) {
    const io = this.bus.io;
    const base = n === 0 ? 0x14 : 0x1c;
    this.affX[n] = ((io[base] | (io[base + 1] << 16)) << 4) >> 4;
    this.affY[n] = ((io[base + 2] | (io[base + 3] << 16)) << 4) >> 4;
  }

  event() {
    const gba = this.gba;
    if (!this.hblank) {
      this.hblank = true;
      this.dispstat |= 2;
      if (this.dispstat & 0x10) gba.raiseIRQ(IRQ_HBLANK);
      if (this.vcount < 160) {
        this.renderLine(this.vcount);
        gba.dma.trigger(2);
      }
      this.next += LINE - HDRAW;
    } else {
      this.hblank = false;
      this.dispstat &= ~2;
      this.vcount++;
      if (this.vcount === 228) this.vcount = 0;
      if (this.vcount === 160) {
        this.dispstat |= 1;
        if (this.dispstat & 8) gba.raiseIRQ(IRQ_VBLANK);
        gba.dma.trigger(1);
        this.latchAffine(0);
        this.latchAffine(1);
        this.frameCount++;
        gba.frameDone = true;
      } else if (this.vcount === 227) {
        this.dispstat &= ~1;
      }
      if (this.vcount === (this.dispstat >>> 8)) {
        this.dispstat |= 4;
        if (this.dispstat & 0x20) gba.raiseIRQ(IRQ_VCOUNT);
      } else {
        this.dispstat &= ~4;
      }
      this.next += HDRAW;
    }
  }

  advanceAffine() {
    const io = this.bus.io;
    this.affX[0] += s16(io[0x11]);
    this.affY[0] += s16(io[0x13]);
    this.affX[1] += s16(io[0x19]);
    this.affY[1] += s16(io[0x1b]);
  }

  renderLine(y) {
    const io = this.bus.io;
    const dispcnt = io[0];
    const out = this.frame, lut = this.lut, base = y * 240;
    if (dispcnt & 0x80) {
      const white = lut[0x7fff];
      for (let x = 0; x < 240; x++) out[base + x] = white;
      this.advanceAffine();
      return;
    }
    const mode = dispcnt & 7;
    let bgMask = (dispcnt >>> 8) & 0xf;
    switch (mode) {
      case 0: break;
      case 1: bgMask &= 7; break;
      case 2: bgMask &= 0xc; break;
      case 3: case 4: case 5: bgMask &= 4; break;
      default: bgMask = 0;
    }
    for (let i = 0; i < 4; i++) {
      if (!(bgMask & (1 << i))) continue;
      if (mode === 0 || (mode === 1 && i < 2)) this.renderText(i, y);
      else if (mode <= 2) this.renderAffine(i);
      else this.renderBitmap(mode, dispcnt);
      if (io[4 + i] & 0x40) this.mosaicLine(this.bg[i], (io[0x26] & 15) + 1);
    }

    this.objColor.fill(-1);
    this.objWin.fill(0);
    this.anySemi = false;
    if (dispcnt & 0x1000) this.renderSprites(y, mode, dispcnt);

    const winOn = (dispcnt & 0xe000) !== 0;
    if (winOn) this.computeWindows(y, dispcnt);

    // Background order by priority, then index.
    let count = 0;
    const order = this.order;
    for (let p = 0; p < 4; p++) {
      for (let i = 0; i < 4; i++) {
        if ((bgMask & (1 << i)) && (io[4 + i] & 3) === p) order[count++] = i;
      }
    }
    const prio = [io[4] & 3, io[5] & 3, io[6] & 3, io[7] & 3, 0, 4];

    const bldcnt = io[0x28], bldalpha = io[0x29], bldy = io[0x2a];
    const eva = Math.min(16, bldalpha & 31), evb = Math.min(16, (bldalpha >> 8) & 31);
    const evy = Math.min(16, bldy & 31);
    const blendMode = (bldcnt >> 6) & 3;
    const pal = this.bus.pal16;
    const backdrop = pal[0] & 0x7fff;
    const bg = this.bg, objColor = this.objColor, objPrio = this.objPrio, objSemi = this.objSemi, win = this.win;
    const empty = this.emptyLine;
    // Layers in priority order, padded with an always-transparent line.
    const n0 = count > 0 ? order[0] : 0, n1 = count > 1 ? order[1] : 0, n2 = count > 2 ? order[2] : 0, n3 = count > 3 ? order[3] : 0;
    const L0 = count > 0 ? bg[n0] : empty, L1 = count > 1 ? bg[n1] : empty;
    const L2 = count > 2 ? bg[n2] : empty, L3 = count > 3 ? bg[n3] : empty;
    const P0 = prio[n0], P1 = prio[n1], P2 = prio[n2], P3 = prio[n3];

    if (!winOn && blendMode === 0 && !this.anySemi) {
      // Fast path: only the topmost opaque pixel matters.
      for (let x = 0; x < 240; x++) {
        let c, p, v;
        if ((v = L0[x]) >= 0) { c = v; p = P0; }
        else if ((v = L1[x]) >= 0) { c = v; p = P1; }
        else if ((v = L2[x]) >= 0) { c = v; p = P2; }
        else if ((v = L3[x]) >= 0) { c = v; p = P3; }
        else { c = backdrop; p = 4; }
        const oc = objColor[x];
        if (oc >= 0 && objPrio[x] <= p) c = oc;
        out[base + x] = lut[c];
      }
      this.advanceAffine();
      return;
    }

    const m0 = 1 << n0, m1 = 1 << n1, m2 = 1 << n2, m3 = 1 << n3;
    for (let x = 0; x < 240; x++) {
      const w = winOn ? win[x] : 0x3f;
      let c1 = backdrop, l1 = 5, p1 = 4, c2 = backdrop, l2 = 5, p2 = 4;
      let found = 0, v;
      if ((w & m0) && (v = L0[x]) >= 0) { c1 = v; l1 = n0; p1 = P0; found = 1; }
      if ((w & m1) && (v = L1[x]) >= 0) {
        if (!found) { c1 = v; l1 = n1; p1 = P1; found = 1; } else { c2 = v; l2 = n1; p2 = P1; found = 2; }
      }
      if (found < 2 && (w & m2) && (v = L2[x]) >= 0) {
        if (!found) { c1 = v; l1 = n2; p1 = P2; found = 1; } else { c2 = v; l2 = n2; p2 = P2; found = 2; }
      }
      if (found < 2 && (w & m3) && (v = L3[x]) >= 0) {
        if (!found) { c1 = v; l1 = n3; p1 = P3; } else { c2 = v; l2 = n3; p2 = P3; }
      }
      const oc = objColor[x];
      let semi = false;
      if ((w & 0x10) && oc >= 0) {
        const op = objPrio[x];
        if (op <= p1) {
          c2 = c1; l2 = l1; p2 = p1;
          c1 = oc; l1 = 4; p1 = op;
          semi = objSemi[x] === 1;
        } else if (op <= p2) {
          c2 = oc; l2 = 4; p2 = op;
        }
      }
      let color = c1;
      if (semi && (bldcnt & (0x100 << l2))) {
        color = blendAlpha(c1, c2, eva, evb);
      } else if ((w & 0x20) && (bldcnt & (1 << l1))) {
        if (blendMode === 1) {
          if (bldcnt & (0x100 << l2)) color = blendAlpha(c1, c2, eva, evb);
        } else if (blendMode === 2) color = brighten(c1, evy);
        else if (blendMode === 3) color = darken(c1, evy);
      }
      out[base + x] = lut[color];
    }
    this.advanceAffine();
  }

  mosaicLine(line, size) {
    if (size <= 1) return;
    for (let x = 0; x < 240; x++) {
      const m = x - (x % size);
      if (m !== x) line[x] = line[m];
    }
  }

  renderText(n, y) {
    const io = this.bus.io, vram = this.bus.vram, vram16 = this.bus.vram16, pal = this.bus.pal16;
    const cnt = io[4 + n];
    const charBase = ((cnt >> 2) & 3) << 14;
    const screenBase = ((cnt >> 8) & 0x1f) << 11;
    const c256 = cnt & 0x80;
    const size = cnt >> 14;
    const hofs = io[8 + n * 2] & 0x1ff, vofs = io[9 + n * 2] & 0x1ff;
    let yy = y;
    if (cnt & 0x40) { const mv = ((io[0x26] >> 4) & 15) + 1; yy -= yy % mv; }
    yy = (yy + vofs) & ((size & 2) ? 511 : 255);
    const wMask = (size & 1) ? 511 : 255;
    const line = this.bg[n];
    let rowBase = screenBase + (((yy >> 3) & 31) << 6);
    if (yy >= 256) rowBase += size === 3 ? 0x1000 : 0x800;
    const py = yy & 7;
    const vram32 = this.bus.vram32;
    const tmp = this.tileBuf;
    const firstTile = hofs >> 3;
    // Decode 31 whole tiles (248 px) into a scratch row, then copy the visible 240.
    for (let t = 0; t < 31; t++) {
      const sx = ((firstTile + t) << 3) & wMask;
      let addr = rowBase + (((sx >> 3) & 31) << 1);
      if (sx >= 256) addr += 0x800;
      const entry = vram16[(addr & 0xffff) >> 1];
      const tile = entry & 0x3ff;
      const hflip = entry & 0x400;
      const ty = (entry & 0x800) ? 7 - py : py;
      const o = t << 3;
      if (c256) {
        const tAddr = charBase + (tile << 6) + (ty << 3);
        const w0 = tAddr < 0x10000 ? vram32[tAddr >> 2] : 0;
        const w1 = tAddr < 0x10000 ? vram32[(tAddr >> 2) + 1] : 0;
        if ((w0 | w1) === 0) { tmp.fill(-1, o, o + 8); continue; }
        for (let i = 0; i < 8; i++) {
          const idx = (i < 4 ? w0 >>> (i << 3) : w1 >>> ((i - 4) << 3)) & 0xff;
          tmp[o + (hflip ? 7 - i : i)] = idx ? pal[idx] & 0x7fff : -1;
        }
      } else {
        const tAddr = charBase + (tile << 5) + (ty << 2);
        const w = tAddr < 0x10000 ? vram32[tAddr >> 2] : 0;
        if (w === 0) { tmp.fill(-1, o, o + 8); continue; }
        const pb = (entry >> 12) << 4;
        if (hflip) {
          for (let i = 0; i < 8; i++) { const idx = (w >>> (i << 2)) & 15; tmp[o + 7 - i] = idx ? pal[pb + idx] & 0x7fff : -1; }
        } else {
          for (let i = 0; i < 8; i++) { const idx = (w >>> (i << 2)) & 15; tmp[o + i] = idx ? pal[pb + idx] & 0x7fff : -1; }
        }
      }
    }
    line.set(tmp.subarray(hofs & 7, (hofs & 7) + 240));
  }

  renderAffine(n) {
    const io = this.bus.io, vram = this.bus.vram, pal = this.bus.pal16;
    const cnt = io[4 + n];
    const charBase = ((cnt >> 2) & 3) << 14;
    const screenBase = ((cnt >> 8) & 0x1f) << 11;
    const dim = 128 << (cnt >> 14);
    const mask = dim - 1;
    const wrap = cnt & 0x2000;
    const pBase = n === 2 ? 0x10 : 0x18;
    const pa = s16(io[pBase]), pc = s16(io[pBase + 2]);
    let tx = this.affX[n - 2], ty = this.affY[n - 2];
    const shift = 4 + (cnt >> 14);
    const line = this.bg[n];
    for (let x = 0; x < 240; x++, tx += pa, ty += pc) {
      let ix = tx >> 8, iy = ty >> 8;
      if (wrap) { ix &= mask; iy &= mask; }
      else if (ix < 0 || iy < 0 || ix >= dim || iy >= dim) { line[x] = -1; continue; }
      const tile = vram[(screenBase + ((iy >> 3) << shift) + (ix >> 3)) & 0xffff];
      const idx = vram[(charBase + (tile << 6) + ((iy & 7) << 3) + (ix & 7)) & 0xffff];
      line[x] = idx ? pal[idx] & 0x7fff : -1;
    }
  }

  renderBitmap(mode, dispcnt) {
    const io = this.bus.io, vram = this.bus.vram, vram16 = this.bus.vram16, pal = this.bus.pal16;
    const pa = s16(io[0x10]), pc = s16(io[0x12]);
    let tx = this.affX[0], ty = this.affY[0];
    const line = this.bg[2];
    const frameOff = (dispcnt & 0x10) ? 0xa000 : 0;
    for (let x = 0; x < 240; x++, tx += pa, ty += pc) {
      const ix = tx >> 8, iy = ty >> 8;
      if (mode === 3) {
        line[x] = (ix >= 0 && iy >= 0 && ix < 240 && iy < 160) ? vram16[iy * 240 + ix] & 0x7fff : -1;
      } else if (mode === 4) {
        if (ix >= 0 && iy >= 0 && ix < 240 && iy < 160) {
          const idx = vram[frameOff + iy * 240 + ix];
          line[x] = idx ? pal[idx] & 0x7fff : -1;
        } else line[x] = -1;
      } else {
        line[x] = (ix >= 0 && iy >= 0 && ix < 160 && iy < 128) ? vram16[(frameOff >> 1) + iy * 160 + ix] & 0x7fff : -1;
      }
    }
  }

  renderSprites(y, mode, dispcnt) {
    const oam16 = this.bus.oam16, vram = this.bus.vram, pal = this.bus.pal16, io = this.bus.io;
    const oneD = dispcnt & 0x40;
    const mosH = ((io[0x26] >> 8) & 15) + 1, mosV = ((io[0x26] >> 12) & 15) + 1;
    const objColor = this.objColor, objPrio = this.objPrio, objSemi = this.objSemi, objWin = this.objWin;
    for (let i = 0; i < 128; i++) {
      const a0 = oam16[i * 4], a1 = oam16[i * 4 + 1], a2 = oam16[i * 4 + 2];
      const affine = a0 & 0x100;
      if (!affine && (a0 & 0x200)) continue;
      const objMode = (a0 >> 10) & 3;
      if (objMode === 3) continue;
      const si = ((a0 >> 14) << 2) | (a1 >> 14);
      const w = OBJ_W[si], h = OBJ_H[si];
      if (!w) continue;
      const dbl = affine && (a0 & 0x200);
      const bw = dbl ? w * 2 : w, bh = dbl ? h * 2 : h;
      let sy = a0 & 0xff;
      if (sy + bh > 256) sy -= 256;
      let row = y - sy;
      if (row < 0 || row >= bh) continue;
      const sx = (a1 << 23) >> 23;
      const tileBase = a2 & 0x3ff;
      if (mode >= 3 && tileBase < 512) continue;
      const prio = (a2 >> 10) & 3;
      const palBase = 256 + ((a2 >> 12) << 4);
      const c256 = a0 & 0x2000;
      const mosaic = a0 & 0x1000;
      if (mosaic) row -= row % mosV;
      const rowTiles = oneD ? (c256 ? (w >> 3) << 1 : w >> 3) : 32;
      const semi = objMode === 1 ? 1 : 0;
      const isWin = objMode === 2;

      let pa = 256, pb = 0, pc = 0, pd = 256, hflip = 0, vflip = 0;
      if (affine) {
        const p = ((a1 >> 9) & 31) * 16;
        pa = s16(oam16[p + 3]); pb = s16(oam16[p + 7]);
        pc = s16(oam16[p + 11]); pd = s16(oam16[p + 15]);
      } else {
        hflip = a1 & 0x1000; vflip = a1 & 0x2000;
      }
      const hw = bw >> 1, hh = bh >> 1;
      const dy = row - hh;
      for (let ix = 0; ix < bw; ix++) {
        const px = sx + ix;
        if (px < 0) continue;
        if (px >= 240) break;
        let mx = ix;
        if (mosaic && mosH > 1) mx = ix - (ix % mosH);
        let u, v;
        if (affine) {
          const dx = mx - hw;
          u = ((pa * dx + pb * dy) >> 8) + (w >> 1);
          v = ((pc * dx + pd * dy) >> 8) + (h >> 1);
          if (u < 0 || v < 0 || u >= w || v >= h) continue;
        } else {
          u = hflip ? w - 1 - mx : mx;
          v = vflip ? h - 1 - row : row;
        }
        let color;
        if (c256) {
          const tile = (tileBase + (v >> 3) * rowTiles + ((u >> 3) << 1)) & 0x3ff;
          const idx = vram[0x10000 + (tile << 5) + ((v & 7) << 3) + (u & 7)];
          if (!idx) continue;
          color = pal[256 + idx] & 0x7fff;
        } else {
          const tile = (tileBase + (v >> 3) * rowTiles + (u >> 3)) & 0x3ff;
          const b = vram[0x10000 + (tile << 5) + ((v & 7) << 2) + ((u & 7) >> 1)];
          const idx = (u & 1) ? b >> 4 : b & 15;
          if (!idx) continue;
          color = pal[palBase + idx] & 0x7fff;
        }
        if (isWin) { objWin[px] = 1; continue; }
        if (objColor[px] < 0 || prio < objPrio[px]) {
          objColor[px] = color;
          objPrio[px] = prio;
          objSemi[px] = semi;
          if (semi) this.anySemi = true;
        }
      }
    }
  }

  computeWindows(y, dispcnt) {
    const io = this.bus.io, win = this.win;
    const winin = io[0x24], winout = io[0x25];
    win.fill(winout & 0x3f);
    if (dispcnt & 0x8000) {
      const ow = (winout >> 8) & 0x3f, objWin = this.objWin;
      for (let x = 0; x < 240; x++) if (objWin[x]) win[x] = ow;
    }
    if (dispcnt & 0x4000) this.applyWindow(1, (winin >> 8) & 0x3f, y);
    if (dispcnt & 0x2000) this.applyWindow(0, winin & 0x3f, y);
  }

  applyWindow(n, flags, y) {
    const io = this.bus.io, win = this.win;
    const h = io[0x20 + n], v = io[0x22 + n];
    const x1 = h >> 8, x2 = h & 0xff, y1 = v >> 8, y2 = v & 0xff;
    const inY = y1 <= y2 ? (y >= y1 && y < y2) : (y >= y1 || y < y2);
    if (!inY) return;
    if (x1 <= x2) {
      const end = Math.min(x2, 240);
      for (let x = x1; x < end; x++) win[x] = flags;
    } else {
      const end = Math.min(x2, 240);
      for (let x = 0; x < end; x++) win[x] = flags;
      for (let x = x1; x < 240; x++) win[x] = flags;
    }
  }
}
