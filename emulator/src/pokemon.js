// Bag, PC-item and money editing for the English Generation 3 Pokémon games.
//
// Layouts come from the pret decompilations (pokeruby, pokeemerald,
// pokefirered). Item names, pockets and prices are read from the ROM's own
// item table, found by searching for its first real entry (MASTER BALL).
// Emerald and FireRed/LeafGreen XOR bag quantities and money with a per-save
// key; PC item quantities are stored plainly in every game.

const CHARS = (() => {
  const t = new Array(256).fill('');
  t[0x00] = ' ';
  for (let i = 0; i < 10; i++) t[0xa1 + i] = String(i);
  for (let i = 0; i < 26; i++) { t[0xbb + i] = String.fromCharCode(65 + i); t[0xd5 + i] = String.fromCharCode(97 + i); }
  Object.assign(t, {
    0x1b: 'é', 0xab: '!', 0xac: '?', 0xad: '.', 0xae: '-', 0xb0: '…', 0xb1: '“', 0xb2: '”',
    0xb3: '‘', 0xb4: '’', 0xb5: '♂', 0xb6: '♀', 0xb8: ',', 0xba: '/', 0x5c: '(', 0x5d: ')',
    0x2d: '&', 0x53: 'PK', 0x54: 'MN',
  });
  return t;
})();

export function decodeText(bytes, off, max) {
  let s = '';
  for (let i = 0; i < max; i++) {
    const b = bytes[off + i];
    if (b === 0xff) break;
    s += CHARS[b];
  }
  return s;
}

function encodeAscii(str) {
  const out = [];
  for (const ch of str) {
    if (ch === ' ') out.push(0x00);
    else if (ch >= 'A' && ch <= 'Z') out.push(0xbb + ch.charCodeAt(0) - 65);
  }
  return out;
}

const POCKETS_RSE = (o) => [
  { key: 'items', label: 'Items', off: o.items[0], count: o.items[1], pocket: 1, max: o.bagMax },
  { key: 'balls', label: 'Poké Balls', off: o.balls[0], count: o.balls[1], pocket: 2, max: o.bagMax },
  { key: 'tmhm', label: 'TMs & HMs', off: o.tmhm[0], count: o.tmhm[1], pocket: 3, max: o.bagMax },
  { key: 'berries', label: 'Berries', off: o.berries[0], count: o.berries[1], pocket: 4, max: 999 },
  { key: 'key', label: 'Key Items', off: o.key[0], count: o.key[1], pocket: 5, max: 1 },
  { key: 'pc', label: 'PC', off: o.pc[0], count: o.pc[1], pocket: 0, max: 999, plain: true },
];

export const PROFILES = [
  {
    id: 'emerald', name: 'Pokémon Emerald', codes: ['BPEE'], tested: true, itemCount: 377,
    sb1Ptr: 0x03005d8c, sb2Ptr: 0x03005d90, keyOff: 0xac, money: 0x490,
    pockets: POCKETS_RSE({ items: [0x560, 30], key: [0x5d8, 30], balls: [0x650, 16], tmhm: [0x690, 64], berries: [0x790, 46], pc: [0x498, 50], bagMax: 99 }),
  },
  {
    id: 'frlg', name: 'Pokémon FireRed / LeafGreen', codes: ['BPRE', 'BPGE'], tested: false, itemCount: 375,
    sb1Ptr: 0x03005008, sb2Ptr: 0x0300500c, keyOff: 0xf20, money: 0x290,
    pockets: [
      { key: 'items', label: 'Items', off: 0x310, count: 42, pocket: 1, max: 999 },
      { key: 'balls', label: 'Poké Balls', off: 0x430, count: 13, pocket: 3, max: 999 },
      { key: 'tmhm', label: 'TM Case', off: 0x464, count: 58, pocket: 4, max: 999 },
      { key: 'berries', label: 'Berry Pouch', off: 0x54c, count: 43, pocket: 5, max: 999 },
      { key: 'key', label: 'Key Items', off: 0x3b8, count: 30, pocket: 2, max: 1 },
      { key: 'pc', label: 'PC', off: 0x298, count: 30, pocket: 0, max: 999, plain: true },
    ],
  },
  {
    id: 'rs', name: 'Pokémon Ruby / Sapphire', codes: ['AXVE', 'AXPE'], tested: false, itemCount: 349,
    sb1Fixed: 0x02025734, keyOff: null, money: 0x490,
    pockets: POCKETS_RSE({ items: [0x560, 20], key: [0x5b0, 20], balls: [0x600, 16], tmhm: [0x640, 64], berries: [0x740, 46], pc: [0x498, 50], bagMax: 99 }),
  },
];

export function findProfile(code) {
  return PROFILES.find((p) => p.codes.includes(code)) || null;
}

// Locates gItems in the ROM. Each entry is 44 bytes; entry 1 is MASTER BALL.
// Unused entries carry item ID 0, so an entry is valid if its ID is its own
// index or 0 and its pocket number is in range.
export function findItemTable(rom, count) {
  const needle = [...encodeAscii('MASTER BALL'), 0xff];
  const n = rom.length - 64;
  for (let i = 44; i < n; i += 4) {
    if (rom[i] !== needle[0]) continue;
    let ok = true;
    for (let k = 1; k < needle.length; k++) if (rom[i + k] !== needle[k]) { ok = false; break; }
    if (!ok) continue;
    if (rom[i + 14] !== 1 || rom[i + 15] !== 0) continue; // itemId == 1
    const base = i - 44;
    if (base + count * 44 > rom.length) continue;
    const items = [];
    for (let id = 0; id < count; id++) {
      const e = base + id * 44;
      const itemId = rom[e + 14] | (rom[e + 15] << 8);
      const pocket = rom[e + 26];
      if ((itemId !== id && itemId !== 0) || pocket > 5) { ok = false; break; }
      items.push({ id, name: decodeText(rom, e, 14), price: rom[e + 16] | (rom[e + 17] << 8), pocket: itemId === 0 && id !== 0 ? 0 : pocket });
    }
    if (ok) return items;
  }
  return null;
}

export class BagEditor {
  constructor(gba) {
    this.gba = gba;
    this.profile = findProfile(gba.cart.code);
    this.items = this.profile ? findItemTable(gba.bus.rom, this.profile.itemCount) : null;
    this.supported = !!(this.profile && this.items);
  }

  // Returns {sb1, key} for the current frame, or null if the save block is not in memory yet.
  locate() {
    const p = this.profile, bus = this.gba.bus;
    let sb1, key = 0;
    if (p.sb1Fixed) sb1 = p.sb1Fixed;
    else {
      sb1 = bus.read32Raw(p.sb1Ptr) >>> 0;
      const sb2 = bus.read32Raw(p.sb2Ptr) >>> 0;
      if (!this.inEwram(sb1, 0xd00) || !this.inEwram(sb2, p.keyOff + 4)) return null;
      key = bus.read32Raw(sb2 + p.keyOff) >>> 0;
    }
    if (!this.inEwram(sb1, 0xd00)) return null;
    return { sb1, key };
  }

  inEwram(addr, len) {
    return addr >= 0x02000000 && addr + len <= 0x02040000;
  }

  r16(addr) { return this.gba.bus.ewram16[(addr & 0x3ffff) >> 1]; }
  w16(addr, v) { this.gba.bus.ewram16[(addr & 0x3ffff) >> 1] = v & 0xffff; }

  // Reads every pocket. Returns null when the game isn't at a point where the
  // bag exists in memory, or when what's there doesn't look like a bag.
  read() {
    if (!this.supported) return null;
    const loc = this.locate();
    if (!loc) return null;
    const { sb1, key } = loc;
    const k16 = key & 0xffff;
    const pockets = [];
    for (const pk of this.profile.pockets) {
      const slots = [];
      for (let i = 0; i < pk.count; i++) {
        const a = sb1 + pk.off + i * 4;
        const id = this.r16(a);
        const raw = this.r16(a + 2);
        const qty = pk.plain ? raw : (raw ^ k16);
        if (id === 0) continue;
        if (id >= this.items.length || qty > 999) return null;
        slots.push({ slot: i, id, qty, name: this.items[id].name });
      }
      pockets.push({ ...pk, slots });
    }
    const rawMoney = this.gba.bus.read32Raw(sb1 + this.profile.money) >>> 0;
    const money = (this.profile.keyOff === null ? rawMoney : (rawMoney ^ key)) >>> 0;
    if (money > 999999) return null;
    return { pockets, money };
  }

  // Sets the quantity in a slot (0 removes the item and compacts the pocket).
  setQuantity(pocketKey, slot, qty) {
    const loc = this.locate();
    if (!loc) throw new Error('The bag isn’t loaded right now. Continue your game first.');
    const pk = this.profile.pockets.find((p) => p.key === pocketKey);
    const a = loc.sb1 + pk.off + slot * 4;
    if (qty <= 0) {
      this.w16(a, 0);
      this.w16(a + 2, pk.plain ? 0 : loc.key);
      this.compact(pk, loc);
      return;
    }
    const q = Math.min(qty, pk.max);
    this.w16(a + 2, pk.plain ? q : (q ^ loc.key));
  }

  // Adds an item, merging with an existing stack in the same pocket.
  addItem(pocketKey, id, qty) {
    const loc = this.locate();
    if (!loc) throw new Error('The bag isn’t loaded right now. Continue your game first.');
    const pk = this.profile.pockets.find((p) => p.key === pocketKey);
    let empty = -1;
    for (let i = 0; i < pk.count; i++) {
      const a = loc.sb1 + pk.off + i * 4;
      const sid = this.r16(a);
      if (sid === id) {
        const cur = pk.plain ? this.r16(a + 2) : (this.r16(a + 2) ^ loc.key) & 0xffff;
        this.setQuantity(pocketKey, i, Math.min(pk.max, cur + qty));
        return;
      }
      if (sid === 0 && empty < 0) empty = i;
    }
    if (empty < 0) throw new Error(`The ${pk.label} pocket is full. Remove something first.`);
    const a = loc.sb1 + pk.off + empty * 4;
    const q = Math.min(qty, pk.max);
    this.w16(a, id);
    this.w16(a + 2, pk.plain ? q : (q ^ loc.key));
  }

  setMoney(value) {
    const loc = this.locate();
    if (!loc) throw new Error('The bag isn’t loaded right now. Continue your game first.');
    const v = Math.max(0, Math.min(999999, Math.floor(value))) >>> 0;
    const stored = this.profile.keyOff === null ? v : (v ^ loc.key) >>> 0;
    const a = loc.sb1 + this.profile.money;
    this.w16(a, stored & 0xffff);
    this.w16(a + 2, stored >>> 16);
  }

  // Moves filled slots to the front so the game never sees gaps.
  compact(pk, loc) {
    const filled = [];
    for (let i = 0; i < pk.count; i++) {
      const a = loc.sb1 + pk.off + i * 4;
      const id = this.r16(a);
      if (id) filled.push([id, this.r16(a + 2)]);
    }
    const emptyQty = pk.plain ? 0 : loc.key & 0xffff;
    for (let i = 0; i < pk.count; i++) {
      const a = loc.sb1 + pk.off + i * 4;
      const e = filled[i];
      this.w16(a, e ? e[0] : 0);
      this.w16(a + 2, e ? e[1] : emptyQty);
    }
  }

  // Items that belong in a pocket, for the "add item" list.
  itemsFor(pocketKey) {
    const pk = this.profile.pockets.find((p) => p.key === pocketKey);
    return this.items.filter((it) => it.id > 0 && it.name && !/^\?+$/.test(it.name) &&
      (pk.pocket === 0 ? it.pocket > 0 : it.pocket === pk.pocket));
  }
}
