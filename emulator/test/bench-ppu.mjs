// Worst-case renderer load: 4 text BGs + 128 64x64 sprites, alpha blending, windows.
import { GBA } from '../src/gba.js';
const gba = new GBA();
const io = gba.bus.io;
io[0] = 0x0000 | 0x1f00 | 0x40 | 0x2000; // mode 0, BG0-3 + OBJ, 1D, WIN0
for (let i = 0; i < 4; i++) io[4 + i] = (i) | (i << 2) | ((28 + i) << 8);
for (let i = 0; i < gba.bus.vram.length; i++) gba.bus.vram[i] = (i * 7) & 0xff;
for (let i = 0; i < 512; i++) gba.bus.pal16[i] = (i * 37) & 0x7fff;
for (let s = 0; s < 128; s++) {
  gba.bus.oam16[s * 4] = (s % 3 === 0 ? 0x0100 | 0x0200 : 0) | ((s * 13) & 0x7f) | (0 << 14);
  gba.bus.oam16[s * 4 + 1] = ((s * 29) % 240) | (3 << 14) | ((s & 31) << 9);
  gba.bus.oam16[s * 4 + 2] = (s * 8) & 0x3ff;
}
for (let p = 0; p < 32; p++) { gba.bus.oam16[p * 16 + 3] = 256; gba.bus.oam16[p * 16 + 15] = 256; }
io[0x28] = 0x3f41; io[0x29] = 0x0808; io[0x20] = 0x20c0; io[0x22] = 0x1080; io[0x24] = 0x3f3f; io[0x25] = 0x1f;
const N = 300;
const t0 = performance.now();
for (let f = 0; f < N; f++) for (let y = 0; y < 160; y++) gba.ppu.renderLine(y);
const ms = (performance.now() - t0) / N;
console.log(`worst-case render: ${ms.toFixed(2)} ms/frame (${(1000 / ms).toFixed(0)} frames/s possible)`);
