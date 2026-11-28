// Save-state round trip: the replay after restoring must be bit-identical.
import fs from 'node:fs';
import { GBA } from '../../src/gba.js';
import { saveState, loadState } from '../../src/state.js';

const rom = process.argv[2] || new URL('./irqsound.gba', import.meta.url);
const gba = new GBA();
gba.loadROM(new Uint8Array(fs.readFileSync(rom)));
for (let f = 0; f < 60; f++) { gba.runFrame(); gba.apu.drain(); }
const snap = structuredClone(saveState(gba));
const run = () => {
  const audio = [];
  for (let f = 0; f < 60; f++) { gba.runFrame(); audio.push(...gba.apu.drain()); }
  return { ewram: gba.bus.ewram.slice(), iwram: gba.bus.iwram.slice(), frame: gba.ppu.frame.slice(), audio, pc: gba.cpu.pc, cycles: gba.cpu.cycles };
};
const a = run();
loadState(gba, snap);
const b = run();
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
const checks = [
  ['EWRAM identical', same(a.ewram, b.ewram)],
  ['IWRAM identical', same(a.iwram, b.iwram)],
  ['frame identical', same(a.frame, b.frame)],
  ['audio identical', same(a.audio, b.audio)],
  ['CPU position identical', a.pc === b.pc && a.cycles === b.cycles],
];
let ok = true;
for (const [n, p] of checks) { console.log(`${p ? 'PASS' : 'FAIL'}  ${n}`); ok &&= p; }
console.log('state size ~', Math.round(JSON.stringify(snap, (k, v) => (ArrayBuffer.isView(v) ? v.length : v)).length / 1024), 'KB (metadata) +',
  Math.round(Object.values(snap).reduce((s, o) => s + (o && typeof o === 'object' ? Object.values(o).reduce((t, v) => t + (ArrayBuffer.isView(v) ? v.byteLength : 0), 0) : 0), 0) / 1024), 'KB arrays');
process.exit(ok ? 0 : 1);
