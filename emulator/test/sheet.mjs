// node test/sheet.mjs out.png frames rom1 rom2 ... -> contact sheet of final frames
import { runRom } from './run.mjs';
import { writePNG } from './run.mjs';
const [out, framesArg, ...roms] = process.argv.slice(2);
const frames = +framesArg;
const cols = 4, rows = Math.ceil(roms.length / cols);
const W = 240 * cols, H = 160 * rows;
const sheet = new Uint32Array(W * H);
roms.forEach((rom, i) => {
  let fb;
  try { fb = runRom(rom, frames, { quiet: true }).gba.ppu.frame; }
  catch (e) { console.log('ERR', rom, e.message); fb = new Uint32Array(240 * 160).fill(0xff0000ff); }
  const ox = (i % cols) * 240, oy = Math.floor(i / cols) * 160;
  for (let y = 0; y < 160; y++) for (let x = 0; x < 240; x++) sheet[(oy + y) * W + ox + x] = fb[y * 240 + x];
  console.log(i, rom.split('/').slice(-2).join('/'));
});
writePNG(out, sheet, W, H);
