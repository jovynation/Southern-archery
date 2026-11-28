// Runs test/hw/irqsound.gba for 120 frames and checks IRQs, VBlankIntrWait,
// LZ77 and DMA-fed FIFO audio.
import fs from 'node:fs';
import { GBA } from '../../src/gba.js';

const gba = new GBA();
gba.log = (m) => console.log('[gba]', m);
gba.loadROM(new Uint8Array(fs.readFileSync(new URL('./irqsound.gba', import.meta.url))));
const audio = [];
for (let f = 0; f < 120; f++) {
  gba.runFrame();
  audio.push(...gba.apu.drain());
}
const ew = gba.bus.ewram32;
const frames = ew[0], lz = ew[1], irqs = ew[2], t1 = ew[3];
let crossings = 0, peak = 0;
for (let i = 2; i < audio.length; i += 2) {
  if ((audio[i] >= 0) !== (audio[i - 2] >= 0)) crossings++;
  peak = Math.max(peak, Math.abs(audio[i]));
}
const seconds = audio.length / 2 / 32768;
const freq = crossings / 2 / seconds;
const checks = [
  ['VBlankIntrWait frames (expect ~119)', frames >= 115 && frames <= 121, frames],
  ['LZ77UnCompWram output matches', lz === 1, lz],
  ['IRQ handler ran', irqs >= frames, irqs],
  ['Timer1 cascade IRQs (expect ~511)', t1 > 450 && t1 < 560, t1],
  ['FIFO audio peak', peak > 0.3, peak.toFixed(3)],
  ['FIFO audio frequency ~512 Hz', Math.abs(freq - 512) < 20, freq.toFixed(1)],
  ['CPU mostly halted (pc in loop)', gba.cpu.T === 1, gba.cpu.pc.toString(16)],
];
let ok = true;
for (const [name, pass, val] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}: ${val}`);
  ok &&= pass;
}
process.exit(ok ? 0 : 1);
