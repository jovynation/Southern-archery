// Bag editor round trip on a synthetic Emerald-shaped cartridge (no ROM needed).
import { GBA } from '../../src/gba.js';
import { BagEditor } from '../../src/pokemon.js';

const enc = (s) => [...s].map((c) => (c === ' ' ? 0 : c >= 'A' && c <= 'Z' ? 0xbb + c.charCodeAt(0) - 65 : 0xa1 + Number(c)));
const rom = new Uint8Array(0x20000);
rom[0xb2] = 0x96;
rom.set(new TextEncoder().encode('POKEMON EMER'), 0xa0);
rom.set(new TextEncoder().encode('BPEE'), 0xac);
const table = 0x10000;
const names = ['????????', 'MASTER BALL', 'ULTRA BALL', 'POTION', 'RARE CANDY'];
const pockets = [0, 2, 2, 1, 1];
for (let id = 0; id < 377; id++) {
  const e = table + id * 44;
  const name = id < names.length ? names[id] : `ITEM ${id}`;
  rom.fill(0, e, e + 44);
  rom.set([...enc(name.replace('?', 'A')).slice(0, 13), 0xff], e);
  if (id === 0) rom.set([0xac, 0xac, 0xac, 0xac, 0xac, 0xac, 0xac, 0xac, 0xff], e);
  rom[e + 14] = id & 0xff; rom[e + 15] = id >> 8;
  rom[e + 26] = id < names.length ? pockets[id] : 1;
}
const gba = new GBA();
gba.loadROM(rom);
const sb1 = 0x02025a00, sb2 = 0x02024a00, key = 0x1234abcd;
gba.bus.write32(0x03005d8c, sb1);
gba.bus.write32(0x03005d90, sb2);
gba.bus.write32(sb2 + 0xac, key);
gba.bus.write32(sb1 + 0x490, (3000 ^ key) >>> 0);
for (let p = 0x498; p < 0x790 + 46 * 4; p += 4) gba.bus.write16(p + sb1 + 2, p >= 0x560 ? key & 0xffff : 0); // empty slots

const ed = new BagEditor(gba);
const checks = [];
const check = (name, ok, val) => checks.push([name, ok, val]);
check('detected Emerald with 377 items', ed.supported && ed.items.length === 377, ed.items && ed.items.length);
let bag = ed.read();
check('initial money decodes to 3000', bag && bag.money === 3000, bag && bag.money);
ed.addItem('items', 4, 50);
ed.addItem('items', 3, 5);
ed.addItem('items', 3, 7);
ed.addItem('balls', 1, 200);
ed.setMoney(999999);
bag = ed.read();
const items = bag.pockets.find((p) => p.key === 'items').slots;
check('added stacks merge', items.length === 2 && items[1].qty === 12, JSON.stringify(items.map((s) => [s.name, s.qty])));
check('ball quantity capped at 99', bag.pockets.find((p) => p.key === 'balls').slots[0].qty === 99, bag.pockets.find((p) => p.key === 'balls').slots[0].qty);
check('money set to 999999', bag.money === 999999, bag.money);
check('quantities stored encrypted', (gba.bus.read16Raw(sb1 + 0x560 + 2) ^ (key & 0xffff)) === 50, gba.bus.read16Raw(sb1 + 0x560 + 2).toString(16));
ed.setQuantity('items', 0, 0);
bag = ed.read();
const after = bag.pockets.find((p) => p.key === 'items').slots;
check('removing compacts the pocket', after.length === 1 && after[0].slot === 0 && after[0].name === 'POTION', JSON.stringify(after.map((s) => [s.slot, s.name])));
check('emptied slot holds the encrypted zero', gba.bus.read16Raw(sb1 + 0x560 + 4 + 2) === (key & 0xffff), gba.bus.read16Raw(sb1 + 0x564 + 2).toString(16));
let ok = true;
for (const [n, p, v] of checks) { console.log(`${p ? 'PASS' : 'FAIL'}  ${n}: ${v}`); ok &&= p; }
process.exit(ok ? 0 : 1);
