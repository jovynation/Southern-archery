// Scripted play-through driver for testing games headlessly.
//   node test/drive.mjs <rom> <outdir> "<script>" [--load=state.bin] [--save=battery.sav]
// Script steps, separated by ';':
//   wait N            run N frames
//   KEY [N]           tap a key (A, B, START, SELECT, UP, DOWN, LEFT, RIGHT, L, R), then wait N (default 30)
//   KEY*C [N]         tap C times, N frames apart
//   hold KEY N        hold a key for N frames
//   shot NAME         write NAME.png
//   state NAME        write a save state to NAME.state
//   battery NAME      write battery save memory to NAME.sav
//   reset             hard reset (keeps battery save)
//   pos [LABEL]       print the player's map position (Pokémon Emerald US)
//   talk [N]          press A every N frames until the current script finishes (Pokémon Emerald US)
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { GBA, KEY } from '../src/gba.js';
import { saveState, loadState } from '../src/state.js';
import { writePNG } from './run.mjs';

const [romPath, outDir, script] = process.argv.slice(2);
const opt = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : null; };
fs.mkdirSync(outDir, { recursive: true });
const gba = new GBA();
const logs = [];
gba.log = (m) => logs.push(`[f${gba.ppu.frameCount}] ${m}`);
gba.loadROM(new Uint8Array(fs.readFileSync(romPath)));
if (opt('save')) gba.cart.loadSave(new Uint8Array(fs.readFileSync(opt('save'))));
if (opt('load')) loadState(gba, v8.deserialize(fs.readFileSync(opt('load'))), { restoreBattery: true });

let frames = 0;
const t0 = Date.now();
const step = (n) => { for (let i = 0; i < n; i++) { gba.runFrame(); gba.apu.drain(); frames++; } };
const tap = (k, gap) => { gba.setKey(KEY[k], true); step(4); gba.setKey(KEY[k], false); step(gap); };

for (const raw of script.split(';').map((s) => s.trim()).filter(Boolean)) {
  const p = raw.split(/\s+/);
  if (p[0] === 'wait') step(+p[1]);
  else if (p[0] === 'hold') { gba.setKey(KEY[p[1]], true); step(+p[2]); gba.setKey(KEY[p[1]], false); step(2); }
  else if (p[0] === 'shot') writePNG(path.join(outDir, p[1] + '.png'), gba.ppu.frame);
  else if (p[0] === 'state') fs.writeFileSync(path.join(outDir, p[1] + '.state'), v8.serialize(saveState(gba)));
  else if (p[0] === 'battery') fs.writeFileSync(path.join(outDir, p[1] + '.sav'), gba.cart.save);
  else if (p[0] === 'reset') gba.reset();
  else if (p[0] === 'talk') {
    // Pokémon Emerald (US): press A (every N frames) until the global script
    // context at 0x03000E40 stops, i.e. the cutscene/dialogue has finished.
    const gap = +(p[1] || 90);
    let presses = 0;
    step(2);
    while (gba.bus.iwram[0xe41] !== 0 && presses < 60) { tap('A', gap); presses++; }
    step(20);
    console.log(`talk: ${presses} presses`);
  }
  else if (p[0] === 'pos') {
    // Pokémon Emerald (US): gSaveBlock1Ptr at 0x03005D8C; pos is the first field.
    const sb1 = gba.bus.read32Raw(0x03005d8c) >>> 0;
    const x = (gba.bus.read16Raw(sb1) << 16) >> 16, y = (gba.bus.read16Raw(sb1 + 2) << 16) >> 16;
    const map = gba.bus.read16Raw(sb1 + 4);
    console.log(`pos ${p[1] || ''}: x=${x} y=${y} mapGroup/Num=${map & 0xff}/${map >> 8} (sb1=${sb1.toString(16)})`);
  }
  else {
    const [k, c] = p[0].split('*');
    if (!(k in KEY)) throw new Error('bad step: ' + raw);
    const gap = p[1] ? +p[1] : 30;
    for (let i = 0; i < (c ? +c : 1); i++) tap(k, gap);
  }
}
const ms = Date.now() - t0;
console.log(`${frames} frames in ${ms} ms (${(frames / (ms / 1000)).toFixed(0)} fps); pc=${gba.cpu.pc.toString(16)} T=${gba.cpu.T}`);
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
