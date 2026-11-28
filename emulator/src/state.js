// Save states: a structured-cloneable snapshot of every component's mutable
// fields. Constant tables, the ROM and the BIOS are left out. Battery save
// memory is recorded but not restored by default, so loading an old state
// never rolls back in-game saves.

const SKIP = {
  cpu: ['gba', 'bus', 'armTable', 'thumbTable'],
  bus: ['gba', 'bios', 'bios16', 'bios32', 'rom', 'rom16', 'rom32', 'romSize',
    'codeCost16', 'codeCost32', 'dataCost16', 'dataCost32',
    'ewram16', 'ewram32', 'iwram16', 'iwram32', 'pal16', 'pal32', 'vram16', 'vram32', 'oam16', 'oam32'],
  ppu: ['gba', 'bus', 'lut'],
  apu: ['gba', 'out', 'outLen'],
  dma: ['gba'],
  timers: ['gba'],
  cart: ['gba'],
  hle: ['gba', 'warned'],
};

const STATE_VERSION = 1;

function isTyped(v) { return ArrayBuffer.isView(v); }

function capture(obj, skip) {
  const out = {};
  for (const key of Object.keys(obj)) {
    if (skip.includes(key)) continue;
    const v = obj[key];
    if (typeof v === 'function') continue;
    if (isTyped(v)) out[key] = v.slice();
    else if (Array.isArray(v)) out[key] = v.map((x) => (x && typeof x === 'object' ? capture(x, []) : x));
    else if (v && typeof v === 'object') out[key] = capture(v, []);
    else out[key] = v;
  }
  return out;
}

function apply(obj, data) {
  for (const key of Object.keys(data)) {
    const v = data[key];
    const cur = obj[key];
    if (isTyped(cur) && isTyped(v)) {
      if (cur.length === v.length) cur.set(v);
      else obj[key] = v.slice();
    } else if (Array.isArray(cur) && Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        if (cur[i] && typeof cur[i] === 'object' && v[i] && typeof v[i] === 'object') apply(cur[i], v[i]);
        else cur[i] = v[i];
      }
    } else if (cur && typeof cur === 'object' && !isTyped(cur) && v && typeof v === 'object') {
      apply(cur, v);
    } else {
      obj[key] = v;
    }
  }
}

export function saveState(gba) {
  return {
    version: STATE_VERSION,
    code: gba.cart.code,
    title: gba.cart.title,
    created: Date.now(),
    gba: { IE: gba.IE, IF: gba.IF, IME: gba.IME, keys: gba.keys, sioNext: gba.sioNext },
    cpu: capture(gba.cpu, SKIP.cpu),
    bus: capture(gba.bus, SKIP.bus),
    ppu: capture(gba.ppu, SKIP.ppu),
    apu: capture(gba.apu, SKIP.apu),
    dma: capture(gba.dma, SKIP.dma),
    timers: capture(gba.timers, SKIP.timers),
    cart: capture(gba.cart, SKIP.cart),
    hle: capture(gba.hle, SKIP.hle),
  };
}

export function loadState(gba, s, { restoreBattery = false } = {}) {
  if (!s || s.version !== STATE_VERSION) throw new Error('This save state is from a different version.');
  if (s.code !== gba.cart.code || s.title !== gba.cart.title) throw new Error('This save state belongs to a different game.');
  const battery = gba.cart.save.slice();
  apply(gba.cpu, s.cpu);
  apply(gba.bus, s.bus);
  apply(gba.ppu, s.ppu);
  apply(gba.apu, s.apu);
  apply(gba.dma, s.dma);
  apply(gba.timers, s.timers);
  apply(gba.cart, s.cart);
  apply(gba.hle, s.hle);
  Object.assign(gba, s.gba);
  if (!restoreBattery) {
    gba.cart.save = battery;
    gba.cart.dirty = false;
  }
  gba.bus.setWaitcnt(gba.bus.io[0x102]);
  gba.apu.outLen = 0;
  gba.updateIRQ();
}
