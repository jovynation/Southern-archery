// Headless runner: node test/run.mjs <rom> [frames] [out.png] [--keys=frame:KEY:len,...]
import fs from 'node:fs';
import zlib from 'node:zlib';
import { GBA, KEY } from '../src/gba.js';

export function writePNG(path, frame, w = 240, h = 160) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const c = frame[y * w + x];
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = c & 0xff; raw[o + 1] = (c >>> 8) & 0xff; raw[o + 2] = (c >>> 16) & 0xff;
    }
  }
  const crcTable = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc = (buf) => {
    let c = -1;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(path, png);
}

export function runRom(romPath, frames, opts = {}) {
  const gba = new GBA();
  gba.log = opts.quiet ? null : (m) => console.log('[gba]', m);
  gba.loadROM(new Uint8Array(fs.readFileSync(romPath)));
  if (opts.save && fs.existsSync(opts.save)) gba.cart.loadSave(new Uint8Array(fs.readFileSync(opts.save)));
  const presses = opts.keys || [];
  const shots = opts.shots || {};
  const t0 = Date.now();
  for (let f = 0; f < frames; f++) {
    for (const p of presses) {
      if (f === p.frame) gba.setKey(KEY[p.key], true);
      if (f === p.frame + p.len) gba.setKey(KEY[p.key], false);
    }
    gba.runFrame();
    gba.apu.drain();
    if (shots[f]) writePNG(shots[f], gba.ppu.frame);
  }
  const ms = Date.now() - t0;
  return { gba, ms };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const rom = args[0];
  const frames = parseInt(args[1] || '120', 10);
  const out = args[2] || 'out.png';
  const keyArg = args.find((a) => a.startsWith('--keys='));
  const saveArg = args.find((a) => a.startsWith('--save='));
  const everyArg = args.find((a) => a.startsWith('--every='));
  const keys = keyArg ? keyArg.slice(7).split(',').map((s) => {
    const [frame, key, len] = s.split(':');
    return { frame: +frame, key, len: +(len || 5) };
  }) : [];
  const shots = {};
  if (everyArg) {
    const every = +everyArg.slice(8);
    for (let f = every - 1; f < frames; f += every) shots[f] = out.replace('.png', `-${f + 1}.png`);
  }
  const { gba, ms } = runRom(rom, frames, { keys, shots, save: saveArg && saveArg.slice(7) });
  writePNG(out, gba.ppu.frame);
  const cpu = gba.cpu;
  console.log(`${frames} frames in ${ms} ms (${(frames / (ms / 1000)).toFixed(1)} fps)`);
  console.log(`pc=${(cpu.pc >>> 0).toString(16)} T=${cpu.T} mode=${cpu.mode.toString(16)} halted=${cpu.halted}`);
  console.log('regs', Array.from(cpu.r).map((v) => (v >>> 0).toString(16)).join(' '));
  console.log(`save=${gba.cart.saveType} rtc=${gba.cart.hasRtc} title=${gba.cart.title} code=${gba.cart.code}`);
}
