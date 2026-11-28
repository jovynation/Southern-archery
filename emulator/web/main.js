import { GBA, KEY, CYCLES_PER_FRAME, CLOCK } from '../src/gba.js';
import { AudioOut } from './audio.js';
import * as store from './storage.js';
import { makeZip, readZip, isZip } from './zip.js';
import { bindTouchControls } from './touch.js';
import { saveState, loadState } from '../src/state.js';
import { BagEditor } from '../src/pokemon.js';

const $ = (id) => document.getElementById(id);
const FRAME_MS = (1000 * CYCLES_PER_FRAME) / CLOCK;
const SAVE_LABELS = {
  flash128: 'Flash 128 KB', flash64: 'Flash 64 KB', sram: 'SRAM 32 KB', eeprom: 'EEPROM', none: 'None',
};

const gba = new GBA();
const audio = new AudioOut();
const logLines = [];
gba.log = (m) => {
  logLines.push(m);
  if (logLines.length > 40) logLines.shift();
};

const settings = Object.assign(
  { volume: 0.8, muted: false, filter: 'sharp', scale: 'fit', touch: 'auto', ff: 3 },
  store.loadSettings(),
);

let loaded = false;
let paused = false;
let autoPaused = false;
let ffToggle = false;
let ffKey = false;
let ffPad = false;
let saveKey = '';
let romFileName = '';
let lastTime = performance.now();
let acc = 0;
let fps = 0, fpsFrames = 0, fpsTime = performance.now();
let pendingImport = null;
let pendingResume = null; // auto state offered on the resume card
let bagEditor = null;
let downloadsCap = null;

if (window.claude && typeof window.claude.use === 'function') {
  window.claude.use('downloads').then((d) => { downloadsCap = d; }).catch(() => {});
}

// ------------------------------------------------------------------ video --
const canvas = $('screen');
const ctx = canvas.getContext('2d', { alpha: false });
const image = ctx.createImageData(240, 160);
const pixels = new Uint32Array(image.data.buffer);

function drawFrame() {
  pixels.set(gba.ppu.frame);
  ctx.putImageData(image, 0, 0);
}

function drawIdle() {
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 240; x++) {
      const dot = (x % 4 === 1 && y % 4 === 1) ? 10 : 0;
      const glow = Math.max(0, 1 - Math.hypot(x - 120, y - 50) / 150) * 14;
      const r = 14 + dot + glow, g = 19 + dot + glow * 0.6, b = 21 + dot;
      pixels[y * 240 + x] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
    }
  }
  ctx.putImageData(image, 0, 0);
}

function layoutScreen() {
  const cell = $('screen-cell');
  const bezel = $('bezel');
  const overW = bezel.offsetWidth - canvas.offsetWidth;
  const overH = bezel.offsetHeight - canvas.offsetHeight;
  const availW = cell.clientWidth - overW;
  const availH = cell.clientHeight - overH;
  let scale = Math.min(availW / 240, availH / 160);
  if (settings.scale === 'int' && scale >= 1) scale = Math.floor(scale);
  scale = Math.max(scale, 0.75);
  canvas.style.width = Math.floor(240 * scale) + 'px';
  canvas.style.height = Math.floor(160 * scale) + 'px';
}

function applyDisplaySettings() {
  document.body.classList.toggle('smooth', settings.filter === 'smooth');
  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  const touch = settings.touch === 'on' || (settings.touch === 'auto' && coarse);
  document.body.classList.toggle('touch', touch);
  requestAnimationFrame(layoutScreen);
}

new ResizeObserver(() => layoutScreen()).observe($('screen-cell'));

// ------------------------------------------------------------------ input --
const sources = { kb: new Set(), touch: new Set(), pad: new Set() };
let held = new Set();

function applyKeys() {
  const next = new Set([...sources.kb, ...sources.touch, ...sources.pad]);
  for (const k of held) if (!next.has(k)) gba.setKey(KEY[k], false);
  for (const k of next) if (!held.has(k)) gba.setKey(KEY[k], true);
  held = next;
}

const KEYMAP = {
  ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
  KeyX: 'A', KeyZ: 'B', KeyA: 'L', KeyS: 'R', Enter: 'START', NumpadEnter: 'START',
  Backspace: 'SELECT', ShiftRight: 'SELECT',
};

function sheetOpen() { return !$('sheet').hidden || !$('bag-sheet').hidden; }

window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape') { e.preventDefault(); toggleSheet(); return; }
  if (sheetOpen() || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = KEYMAP[e.code];
  if (k) {
    e.preventDefault();
    sources.kb.add(k);
    applyKeys();
  } else if (e.code === 'Space') {
    e.preventDefault();
    ffKey = true;
    updateFF();
  } else if (e.code === 'KeyP' && !e.repeat) {
    togglePause();
  }
});

window.addEventListener('keyup', (e) => {
  const k = KEYMAP[e.code];
  if (k) { sources.kb.delete(k); applyKeys(); }
  else if (e.code === 'Space') { ffKey = false; updateFF(); }
});

window.addEventListener('blur', () => {
  sources.kb.clear(); ffKey = false; applyKeys(); updateFF();
});

const touchPads = [$('pad-left'), $('pad-right')].map((root) => bindTouchControls(root, (k, down) => {
  if (down) sources.touch.add(k); else sources.touch.delete(k);
  applyKeys();
}));

let padSig = '';
function pollGamepads() {
  let pads;
  try { pads = navigator.getGamepads ? navigator.getGamepads() : []; } catch { return; }
  const set = new Set();
  let ff = false;
  for (const gp of pads) {
    if (!gp) continue;
    const b = (i) => gp.buttons[i] && gp.buttons[i].pressed;
    const ax = gp.axes[0] || 0, ay = gp.axes[1] || 0;
    if (b(1) || b(3)) set.add('A');
    if (b(0) || b(2)) set.add('B');
    if (b(4)) set.add('L');
    if (b(5)) set.add('R');
    if (b(8)) set.add('SELECT');
    if (b(9)) set.add('START');
    if (b(12) || ay < -0.5) set.add('UP');
    if (b(13) || ay > 0.5) set.add('DOWN');
    if (b(14) || ax < -0.5) set.add('LEFT');
    if (b(15) || ax > 0.5) set.add('RIGHT');
    if (b(7)) ff = true;
  }
  const sig = [...set].sort().join() + ff;
  if (sig !== padSig) {
    padSig = sig;
    sources.pad = set;
    ffPad = ff;
    applyKeys();
    updateFF();
  }
}

// ------------------------------------------------------------- main loop --
function loop(now) {
  requestAnimationFrame(loop);
  pollGamepads();
  if (!loaded || paused) { lastTime = now; return; }
  let dt = now - lastTime;
  lastTime = now;
  if (dt > 120) dt = FRAME_MS;
  const ff = ffActive();
  const speed = ff ? settings.ff : 1;
  acc += dt * speed;
  const maxFrames = ff ? settings.ff + 2 : 3;
  const t0 = performance.now();
  let ran = 0;
  while (acc >= FRAME_MS && ran < maxFrames) {
    gba.runFrame();
    const samples = gba.apu.drain();
    if (!ff) audio.push(samples);
    acc -= FRAME_MS;
    ran++;
    if (performance.now() - t0 > 45) break;
  }
  if (acc > FRAME_MS * maxFrames) acc = 0;
  if (ran) { drawFrame(); fpsFrames += ran; }
  if (now - fpsTime >= 1000) {
    fps = (fpsFrames * 1000) / (now - fpsTime);
    fpsFrames = 0;
    fpsTime = now;
    updateMeter();
  }
}

function ffActive() { return ffToggle || ffKey || ffPad; }

function updateFF() {
  $('btn-ff').setAttribute('aria-pressed', String(ffActive()));
}

function updateMeter() {
  if (!loaded) { $('meter').textContent = ''; return; }
  if (paused) { $('meter').textContent = 'paused'; return; }
  const pct = Math.round((fps / (1000 / FRAME_MS)) * 100);
  $('meter').textContent = `${fps.toFixed(1)} fps · ${pct}%`;
  $('sound-chip').hidden = audio.running || settings.muted;
}

// ---------------------------------------------------------------- ROM I/O --
function looksLikeRom(b) { return b.length >= 0xc0 && b[0xb2] === 0x96; }

async function readRomFile(file) {
  let bytes = new Uint8Array(await file.arrayBuffer());
  let name = file.name;
  if (isZip(bytes)) {
    const entries = await readZip(bytes);
    const rom = entries.find((e) => /\.(gba|agb|bin)$/i.test(e.name)) || entries.find((e) => looksLikeRom(e.data));
    if (!rom) throw new Error('That .zip has no .gba file inside.');
    bytes = rom.data;
    name = rom.name;
  }
  return { bytes, name };
}

async function startRom(bytes, name, persist) {
  if (!looksLikeRom(bytes)) {
    toast("That file isn't a GBA ROM. Choose a .gba file.");
    return;
  }
  await persistSave();
  if (loaded && !pendingResume) await store.putState(saveKey, 'auto', saveState(gba));
  pendingResume = null;
  gba.loadROM(bytes);
  const cart = gba.cart;
  saveKey = `${cart.code}-${cart.title}`.replace(/[^\w-]/g, '_');
  const saved = await store.getSave(saveKey);
  if (saved) {
    cart.loadSave(saved.data);
    setSaveStatus(`Loaded your save from ${fmtTime(saved.updated)}.`);
  } else {
    setSaveStatus('No save for this game in this browser yet. In-game saves are stored automatically.');
  }
  cart.dirty = false;
  loaded = true;
  paused = false;
  acc = 0;
  lastTime = performance.now();
  audio.clear();
  $('insert').hidden = true;
  document.body.classList.add('on');
  romFileName = name;
  updateGameInfo(name);
  const [auto, slot] = await Promise.all([store.getState(saveKey, 'auto'), store.getState(saveKey, 'slot1')]);
  $('state-status').textContent = slot
    ? `Save state from ${fmtTime(slot.created)}. Loading it doesn't change your in-game save.`
    : "No save state yet. A save state freezes the whole game; it doesn't change your in-game save.";
  if (auto && auto.version) {
    pendingResume = auto;
    paused = true;
    $('resume-text').textContent = `You left off at ${fmtTime(auto.created)}.`;
    $('resume-card').hidden = false;
  } else {
    pendingResume = null;
    $('resume-card').hidden = true;
  }
  updatePauseUI();
  if (persist) {
    store.putLastRom({ name, title: cart.title, code: cart.code, data: bytes, added: Date.now() });
  }
}

async function openRomFile(file) {
  audio.init();
  try {
    const { bytes, name } = await readRomFile(file);
    await startRom(bytes, name, true);
  } catch (err) {
    toast(err.message || 'Could not open that file.');
  }
}

function updateGameInfo(name) {
  const c = gba.cart;
  const title = c.title || name || 'Untitled';
  $('subtitle').textContent = title;
  $('bezel-game').textContent = `${title} · ${SAVE_LABELS[c.saveType] || c.saveType}${c.hasRtc ? ' · clock' : ''}`;
  $('info-title').textContent = title;
  $('info-code').textContent = c.code || '—';
  $('info-save').textContent = SAVE_LABELS[c.saveType] || c.saveType;
  $('info-rtc').textContent = c.hasRtc ? "Real-time clock, set from this device's time" : 'None';
  for (const id of ['btn-pause', 'btn-ff', 'btn-reset', 'btn-export', 'btn-import', 'btn-state-save', 'btn-state-load']) $(id).disabled = false;
  bagEditor = new BagEditor(gba);
  $('btn-bag').disabled = !bagEditor.supported;
  $('bag-note').textContent = bagEditor.supported
    ? `Change item quantities and money in ${bagEditor.profile.name}.${bagEditor.profile.tested ? '' : ' This game hasn’t been tested with the editor yet.'}`
    : 'Works with the English versions of Pokémon Ruby, Sapphire, Emerald, FireRed and LeafGreen.';
}

$('btn-load').addEventListener('click', () => { audio.init(); $('rom-input').click(); });
$('btn-load2').addEventListener('click', () => { audio.init(); closeSheet(); $('rom-input').click(); });
$('rom-input').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (f) openRomFile(f);
});

$('btn-resume').addEventListener('click', async () => {
  audio.init();
  const rec = await store.getLastRom();
  if (!rec) { toast('That ROM is no longer stored. Load it again.'); $('btn-resume').hidden = true; return; }
  await startRom(new Uint8Array(rec.data), rec.name, false);
});

store.getLastRom().then((rec) => {
  if (rec && !loaded) {
    const b = $('btn-resume');
    b.textContent = `Resume ${rec.title || rec.name}`;
    b.hidden = false;
  }
});

// Drag and drop a ROM anywhere on the page.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('drop'); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('drop'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('drop');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) openRomFile(f);
});

// ------------------------------------------------------------------- saves --
function fmtTime(t) {
  const d = new Date(t);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function setSaveStatus(msg) { $('save-status').textContent = msg; }

let persisting = false;
async function persistSave() {
  if (!loaded || !gba.cart.dirty || persisting) return;
  persisting = true;
  gba.cart.dirty = false;
  const t = await store.putSave(saveKey, gba.cart.save);
  persisting = false;
  if (t) setSaveStatus(`Game saved in this browser at ${fmtTime(t)}.`);
  else setSaveStatus("This browser wouldn't store the save. Use Export save to keep a copy.");
}

setInterval(persistSave, 1000);
window.addEventListener('pagehide', () => { persistSave(); saveResumePoint(); });

// Resume point: a save state kept automatically so a closed or reloaded tab
// can pick up exactly where it was.
let lastResumeSave = 0;
function saveResumePoint() {
  if (!loaded || pendingResume) return;
  lastResumeSave = Date.now();
  try { store.putState(saveKey, 'auto', saveState(gba)); } catch { /* ignore */ }
}
setInterval(() => {
  if (loaded && !paused && !pendingResume && Date.now() - lastResumeSave > 30000) saveResumePoint();
}, 5000);

function finishResume(useState) {
  const st = pendingResume;
  pendingResume = null;
  $('resume-card').hidden = true;
  if (useState && st) {
    try { loadState(gba, st); } catch (err) { toast(err.message); }
  }
  paused = false;
  acc = 0;
  lastTime = performance.now();
  audio.init();
  audio.clear();
  updatePauseUI();
}
$('resume-yes').addEventListener('click', () => finishResume(true));
$('resume-no').addEventListener('click', () => finishResume(false));

$('btn-state-save').addEventListener('click', async () => {
  if (!loaded || pendingResume) return;
  const st = saveState(gba);
  const ok = await store.putState(saveKey, 'slot1', st);
  if (ok) {
    $('state-status').textContent = `Save state from ${fmtTime(st.created)}. Loading it doesn't change your in-game save.`;
    toast('State saved.');
  } else {
    toast("This browser wouldn't store the state.");
  }
});

$('btn-state-load').addEventListener('click', async () => {
  if (!loaded) return;
  const st = await store.getState(saveKey, 'slot1');
  if (!st) { toast('No save state for this game yet.'); return; }
  try {
    if (pendingResume) { pendingResume = null; $('resume-card').hidden = true; paused = false; }
    loadState(gba, st);
    acc = 0;
    lastTime = performance.now();
    audio.clear();
    closeSheet();
    updatePauseUI();
    toast(`Loaded state from ${fmtTime(st.created)}.`);
  } catch (err) {
    toast(err.message);
  }
});

function safeName(s) { return (s || 'game').trim().replace(/[^\w-]+/g, '_') || 'game'; }

$('btn-export').addEventListener('click', async () => {
  if (!loaded) return;
  const base = safeName(gba.cart.title || romFileName.replace(/\.[^.]+$/, ''));
  const zip = makeZip([{ name: base + '.sav', data: gba.cart.save }]);
  const filename = base + '-save.zip';
  if (downloadsCap) {
    try {
      await downloadsCap.save({ filename, data: new Blob([zip]) });
      toast('Save exported.');
    } catch (err) {
      const code = err && err.code;
      if (code === 'declined') toast('Export cancelled.');
      else if (code === 'rate_limited') toast('Another save prompt is open. Try again in a moment.');
      else if (code === 'host_unavailable') toast('This app cannot save files. Open the page in a browser to export.');
      else toast("Exporting files isn't available in this view.");
    }
    return;
  }
  if (window.top === window) {
    const url = URL.createObjectURL(new Blob([zip], { type: 'application/zip' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('Save exported.');
  } else {
    toast("Exporting files isn't available in this view.");
  }
});

$('btn-import').addEventListener('click', () => $('save-input').click());
$('save-input').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    let data = new Uint8Array(await f.arrayBuffer());
    if (isZip(data)) {
      const entries = await readZip(data);
      const sav = entries.find((x) => /\.sav$/i.test(x.name)) || entries[0];
      if (!sav) throw new Error('That .zip has no save file inside.');
      data = sav.data;
    }
    if (!data.length) throw new Error('That save file is empty.');
    pendingImport = data;
    const expected = gba.cart.save.length;
    $('import-msg').textContent = data.length === expected || gba.cart.saveType === 'eeprom'
      ? 'Replace the current save with this file and restart the game?'
      : `This file is ${data.length.toLocaleString()} bytes; this game expects ${expected.toLocaleString()}. Import it anyway and restart?`;
    $('import-confirm').hidden = false;
  } catch (err) {
    toast(err.message || 'Could not read that save file.');
  }
});
$('import-no').addEventListener('click', () => { pendingImport = null; $('import-confirm').hidden = true; });
$('import-yes').addEventListener('click', () => {
  if (!pendingImport) return;
  gba.reset();
  gba.cart.loadSave(pendingImport);
  gba.cart.dirty = true;
  pendingImport = null;
  $('import-confirm').hidden = true;
  persistSave();
  closeSheet();
  toast('Save imported. The game restarted.');
});

// -------------------------------------------------------------- controls --
function togglePause() {
  if (!loaded || pendingResume) return;
  paused = !paused;
  autoPaused = false;
  if (!paused) { lastTime = performance.now(); acc = 0; audio.init(); }
  updatePauseUI();
}

function updatePauseUI() {
  $('paused-badge').hidden = !paused || !loaded || !!pendingResume;
  $('pause-lbl').textContent = paused ? 'Resume' : 'Pause';
  $('btn-pause').setAttribute('aria-label', paused ? 'Resume' : 'Pause');
  $('pause-icon').innerHTML = paused
    ? '<path d="M3 2l11 6-11 6z"/>'
    : '<rect x="3" y="2" width="3.5" height="12" rx="1"/><rect x="9.5" y="2" width="3.5" height="12" rx="1"/>';
  updateMeter();
}

$('btn-pause').addEventListener('click', togglePause);
$('btn-ff').addEventListener('click', () => {
  ffToggle = !ffToggle;
  if (!ffToggle) audio.clear();
  updateFF();
});
$('sound-chip').addEventListener('click', () => { audio.init(); setTimeout(updateMeter, 300); });
window.addEventListener('pointerdown', () => { if (loaded && audio.ctx && !audio.running) audio.init(); }, { passive: true });

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    persistSave();
    saveResumePoint();
    if (loaded && !paused) { paused = true; autoPaused = true; updatePauseUI(); }
  } else if (autoPaused) {
    paused = false;
    autoPaused = false;
    lastTime = performance.now();
    acc = 0;
    updatePauseUI();
  }
});

// ------------------------------------------------------------------ sheet --
function openSheet() {
  $('sheet').hidden = false;
  $('scrim').hidden = false;
  touchPads.forEach((t) => t.releaseAll());
  sources.kb.clear();
  applyKeys();
  $('btn-close').focus();
}
function closeSheet() {
  $('sheet').hidden = true;
  $('scrim').hidden = true;
  $('reset-confirm').hidden = true;
  $('import-confirm').hidden = true;
  $('diag').hidden = true;
}
function toggleSheet() {
  if (bagOpen()) closeBag();
  else if (sheetOpen()) closeSheet();
  else openSheet();
}
$('btn-menu').addEventListener('click', openSheet);
$('btn-close').addEventListener('click', closeSheet);
$('scrim').addEventListener('click', () => { if (bagOpen()) closeBag(); else closeSheet(); });

$('btn-reset').addEventListener('click', () => { $('reset-confirm').hidden = false; });
$('reset-no').addEventListener('click', () => { $('reset-confirm').hidden = true; });
$('reset-yes').addEventListener('click', () => {
  gba.reset();
  $('reset-confirm').hidden = true;
  closeSheet();
  toast('Game reset.');
});

function bindSetting(id, key, parse = (v) => v) {
  const el = $(id);
  if (el.type === 'checkbox') el.checked = !!settings[key];
  else el.value = String(settings[key]);
  el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
    settings[key] = el.type === 'checkbox' ? el.checked : parse(el.value);
    store.saveSettings(settings);
    applySettings();
  });
}

function applySettings() {
  audio.setVolume(settings.volume);
  audio.setMuted(settings.muted);
  $('ff-lbl').textContent = `Fast ×${settings.ff}`;
  applyDisplaySettings();
}

bindSetting('vol', 'volume', Number);
bindSetting('mute', 'muted');
bindSetting('opt-filter', 'filter');
bindSetting('opt-scale', 'scale');
bindSetting('opt-touch', 'touch');
bindSetting('opt-ff', 'ff', Number);

// ------------------------------------------------------------ bag editor --
let bagPocket = 'items';
let bagWasPaused = false;

function bagOpen() { return !$('bag-sheet').hidden; }

function openBag() {
  if (!bagEditor || !bagEditor.supported) return;
  closeSheet();
  bagWasPaused = paused;
  paused = true;
  updatePauseUI();
  $('bag-sheet').hidden = false;
  $('scrim').hidden = false;
  renderBag();
  $('bag-close').focus();
}

function closeBag() {
  $('bag-sheet').hidden = true;
  $('scrim').hidden = true;
  if (!bagWasPaused && !pendingResume) {
    paused = false;
    lastTime = performance.now();
    acc = 0;
  }
  updatePauseUI();
}

function renderBag() {
  const bag = bagEditor.read();
  $('bag-body').hidden = !bag;
  if (!bag) {
    $('bag-status').textContent = "The bag isn't loaded yet. Continue your saved game (or start a new one) and get to where you can walk around, then open this again.";
    return;
  }
  $('bag-status').textContent = 'The game is paused while you edit. Save in the game afterwards to keep your changes.';
  if (document.activeElement !== $('bag-money')) $('bag-money').value = String(bag.money);
  const tabs = $('bag-tabs');
  tabs.textContent = '';
  for (const p of bag.pockets) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tab';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(p.key === bagPocket));
    b.textContent = `${p.label} (${p.slots.length})`;
    b.addEventListener('click', () => { bagPocket = p.key; renderBag(); });
    tabs.appendChild(b);
  }
  const pocket = bag.pockets.find((p) => p.key === bagPocket) || bag.pockets[0];
  const list = $('bag-list');
  list.textContent = '';
  if (!pocket.slots.length) {
    const e = document.createElement('div');
    e.className = 'bag-empty';
    e.textContent = `Nothing in ${pocket.label}. Add an item below.`;
    list.appendChild(e);
  }
  for (const it of pocket.slots) {
    const row = document.createElement('div');
    row.className = 'bag-row';
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = it.name;
    const q = document.createElement('input');
    q.className = 'qty';
    q.type = 'number';
    q.min = '0';
    q.max = String(pocket.max);
    q.inputMode = 'numeric';
    q.value = String(it.qty);
    q.setAttribute('aria-label', `${it.name} quantity`);
    q.addEventListener('change', () => bagEdit(() => bagEditor.setQuantity(pocket.key, it.slot, clampQty(q.value, pocket.max))));
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'x';
    x.textContent = '×';
    x.setAttribute('aria-label', `Remove ${it.name}`);
    x.addEventListener('click', () => bagEdit(() => bagEditor.setQuantity(pocket.key, it.slot, 0), `Removed ${it.name}.`));
    row.append(nm, q, x);
    list.appendChild(row);
  }
  const sel = $('bag-add-item');
  const prev = sel.value;
  sel.textContent = '';
  const options = bagEditor.itemsFor(pocket.key).slice().sort((a, b) => a.name.localeCompare(b.name));
  for (const it of options) {
    const o = document.createElement('option');
    o.value = String(it.id);
    o.textContent = it.name;
    sel.appendChild(o);
  }
  if (prev && options.some((o) => String(o.id) === prev)) sel.value = prev;
  const qty = $('bag-add-qty');
  qty.max = String(pocket.max);
  if (!qty.value || Number(qty.value) > pocket.max) qty.value = String(Math.min(pocket.max, 99));
  $('bag-add').dataset.pocket = pocket.key;
}

function clampQty(v, max) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, max);
}

function bagEdit(fn, msg = 'Updated. Save in the game to keep it.') {
  try {
    fn();
    toast(msg);
  } catch (err) {
    toast(err.message || 'That change didn’t work.');
  }
  renderBag();
}

$('btn-bag').addEventListener('click', openBag);
$('bag-close').addEventListener('click', closeBag);
$('bag-add').addEventListener('click', () => {
  const id = Number($('bag-add-item').value);
  if (!id) return;
  const pocket = $('bag-add').dataset.pocket;
  const max = Number($('bag-add-qty').max) || 99;
  const n = clampQty($('bag-add-qty').value, max) || 1;
  const name = bagEditor.items[id].name;
  bagEdit(() => bagEditor.addItem(pocket, id, n), `Added ${n} × ${name}. Save in the game to keep it.`);
});
$('bag-money').addEventListener('change', () => bagEdit(() => bagEditor.setMoney(clampQty($('bag-money').value, 999999))));
$('bag-money-max').addEventListener('click', () => bagEdit(() => bagEditor.setMoney(999999)));

// ------------------------------------------------------------ diagnostics --
function hex(v) { return '0x' + (v >>> 0).toString(16); }

function diagReport() {
  const c = gba.cpu, io = gba.bus.io, cart = gba.cart;
  return JSON.stringify({
    app: 'Pocket32',
    game: loaded ? { title: cart.title, code: cart.code, save: cart.saveType, rtc: cart.hasRtc, romBytes: gba.bus.romSize } : null,
    frame: gba.ppu.frameCount,
    fps: Number(fps.toFixed(1)),
    cpu: { pc: hex(c.pc), thumb: c.T, mode: hex(c.mode), halted: c.halted, regs: Array.from(c.r, hex) },
    io: { dispcnt: hex(io[0]), ie: hex(gba.IE), if: hex(gba.IF), ime: gba.IME, waitcnt: hex(io[0x102]) },
    undefinedInstructions: c.undefinedCount,
    log: logLines,
    audio: audio.ctx ? audio.ctx.state : 'off',
    userAgent: navigator.userAgent,
  }, null, 1);
}

$('btn-diag').addEventListener('click', () => {
  const text = diagReport();
  const ta = $('diag');
  ta.value = text;
  const fallback = () => {
    ta.hidden = false;
    ta.focus();
    ta.select();
    toast('Select the report text and copy it.');
  };
  try {
    navigator.clipboard.writeText(text).then(() => toast('Report copied. Paste it into the chat.'), fallback);
  } catch {
    fallback();
  }
});

// ------------------------------------------------------------------ toast --
let toastTimer = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

// ------------------------------------------------------------------- boot --
applySettings();
drawIdle();
updatePauseUI();
requestAnimationFrame(loop);

// Expose for debugging from the console.
window.pocket32 = { gba };
