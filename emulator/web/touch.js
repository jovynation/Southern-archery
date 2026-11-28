// Multi-touch on-screen controls. Fingers may slide between buttons; the
// d-pad reads 8 directions from the finger's offset from its centre.

export function bindTouchControls(root, onChange) {
  const pointers = new Map(); // pointerId -> array of key names
  let pressed = new Set();

  function keysAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || !root.contains(el)) return [];
    const dpad = el.closest('[data-dpad]');
    if (dpad) {
      const r = dpad.getBoundingClientRect();
      const dx = (x - (r.left + r.width / 2)) / (r.width / 2);
      const dy = (y - (r.top + r.height / 2)) / (r.height / 2);
      const ax = Math.abs(dx), ay = Math.abs(dy);
      const keys = [];
      if (Math.max(ax, ay) < 0.18) return keys;
      if (ax > ay * 0.45) keys.push(dx > 0 ? 'RIGHT' : 'LEFT');
      if (ay > ax * 0.45) keys.push(dy > 0 ? 'DOWN' : 'UP');
      return keys;
    }
    const btn = el.closest('[data-key]');
    return btn ? btn.dataset.key.split('+') : [];
  }

  function sync() {
    const next = new Set();
    for (const keys of pointers.values()) for (const k of keys) next.add(k);
    for (const k of pressed) if (!next.has(k)) onChange(k, false);
    for (const k of next) if (!pressed.has(k)) onChange(k, true);
    pressed = next;
    root.querySelectorAll('[data-key]').forEach((b) => {
      b.classList.toggle('down', b.dataset.key.split('+').every((k) => next.has(k)));
    });
    root.querySelectorAll('[data-dpad]').forEach((d) => {
      for (const dir of ['UP', 'DOWN', 'LEFT', 'RIGHT']) d.classList.toggle('d-' + dir.toLowerCase(), next.has(dir));
    });
  }

  function onDown(e) {
    if (!e.target.closest('[data-key],[data-dpad]')) return;
    e.preventDefault();
    try { root.setPointerCapture(e.pointerId); } catch { /* not supported */ }
    pointers.set(e.pointerId, keysAt(e.clientX, e.clientY));
    sync();
    if (navigator.vibrate) { try { navigator.vibrate(8); } catch { /* ignore */ } }
  }

  function onMove(e) {
    if (!pointers.has(e.pointerId)) return;
    e.preventDefault();
    const keys = keysAt(e.clientX, e.clientY);
    const prev = pointers.get(e.pointerId);
    if (keys.join() !== prev.join()) {
      pointers.set(e.pointerId, keys);
      sync();
    }
  }

  function onUp(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    sync();
  }

  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onUp);
  root.addEventListener('lostpointercapture', onUp);
  root.addEventListener('contextmenu', (e) => e.preventDefault());

  return {
    releaseAll() { pointers.clear(); sync(); },
  };
}
