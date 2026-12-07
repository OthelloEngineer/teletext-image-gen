import './style.css';
import { App } from './app/app';
import { PageView, normRect } from './ui/view';
import { buildUI } from './ui/panels';
import { decodeHash, fromBin, fromTTI } from './teletext/formats';
import { COLS, PAGE_H, PAGE_W, ROWS } from './teletext/constants';

const canvas = document.getElementById('page-canvas') as HTMLCanvasElement;
const wrap = document.getElementById('canvas-wrap')!;
const view = new PageView(canvas, wrap);
const app = new App(view, document.getElementById('status')!);
buildUI(app, document.getElementById('panel')!, document.getElementById('toolbar')!);
view.setAspect(app.aspect);
app.notify();
void document.fonts.load('20px Bedstead').then(() => view.draw());

// ---- header clock, teletext style: "Mon 07 Dec 17:42/31" -----------------------------------------------
const dateEl = document.getElementById('hdr-date')!;
const timeEl = document.getElementById('hdr-time')!;
function tick() {
  const d = new Date();
  const day = d.toLocaleDateString('en-GB', { weekday: 'short' });
  const mon = d.toLocaleDateString('en-GB', { month: 'short' });
  dateEl.textContent = `${day} ${String(d.getDate()).padStart(2, '0')} ${mon}`;
  timeEl.textContent = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}/${String(d.getSeconds()).padStart(2, '0')}`;
}
tick();
setInterval(tick, 1000);

// ---- pointer interaction on the page ---------------------------------------------------------------------
type Drag =
  | { kind: 'place'; x0: number; y0: number; px: number; py: number }
  | { kind: 'region'; r0: number; c0: number }
  | { kind: 'select'; r0: number; c0: number }
  | { kind: 'move'; r0: number; c0: number; dr: number; dc: number }
  | { kind: 'pixel' };
let drag: Drag | null = null;

const cellAt = (x: number, y: number) => ({
  r: Math.max(0, Math.min(ROWS - 1, Math.floor(y / 20))),
  c: Math.max(0, Math.min(COLS - 1, Math.floor(x / 12))),
});

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  canvas.focus();
  const { x, y } = view.clientToLogical(e.clientX, e.clientY);
  const cell = cellAt(x, y);
  canvas.setPointerCapture(e.pointerId);
  switch (app.tool) {
    case 'place':
      if (!app.source) return;
      drag = { kind: 'place', x0: x, y0: y, px: app.placement.x, py: app.placement.y };
      app.updateOverlays(0.45);
      break;
    case 'region':
      drag = { kind: 'region', r0: cell.r, c0: cell.c };
      app.setRegion({ col: cell.c, row: cell.r, cols: 1, rows: 1 }, false);
      break;
    case 'pixel':
      app.pixelDown(x, y, e.button);
      drag = { kind: 'pixel' };
      break;
    case 'fill':
      app.fillAt(x, y, e.button);
      break;
    case 'text':
      app.setCursor(cell.r, cell.c);
      break;
    case 'select': {
      const s = app.selection && normRect(app.selection);
      if (s && cell.r >= s.r0 && cell.r <= s.r1 && cell.c >= s.c0 && cell.c <= s.c1 && e.button === 0) {
        drag = { kind: 'move', r0: cell.r, c0: cell.c, dr: 0, dc: 0 };
      } else {
        drag = { kind: 'select', r0: cell.r, c0: cell.c };
        app.selection = { r0: cell.r, c0: cell.c, r1: cell.r, c1: cell.c };
        app.cursor = { ...cell };
        app.notify();
      }
      break;
    }
  }
});

canvas.addEventListener('pointermove', (e) => {
  const { x, y } = view.clientToLogical(e.clientX, e.clientY);
  const inside = x >= 0 && y >= 0 && x < PAGE_W && y < PAGE_H;
  const cell = cellAt(x, y);
  app.setHover(inside ? cell : null);
  if (!drag) return;
  switch (drag.kind) {
    case 'place':
      app.placement = { ...app.placement, x: drag.px + (x - drag.x0) * app.aspect, y: drag.py + (y - drag.y0) };
      app.requestConvert();
      app.updateOverlays(0.45);
      break;
    case 'region': {
      const r0 = Math.min(drag.r0, cell.r), r1 = Math.max(drag.r0, cell.r);
      const c0 = Math.min(drag.c0, cell.c), c1 = Math.max(drag.c0, cell.c);
      app.region = { col: c0, row: r0, cols: c1 - c0 + 1, rows: r1 - r0 + 1 };
      app.updateOverlays();
      break;
    }
    case 'pixel':
      app.pixelMove(x, y);
      break;
    case 'select':
      app.selection = { r0: drag.r0, c0: drag.c0, r1: cell.r, c1: cell.c };
      app.updateOverlays();
      break;
    case 'move': {
      drag.dr = cell.r - drag.r0;
      drag.dc = cell.c - drag.c0;
      const sel = app.selectionCells();
      const s = normRect(app.selection!);
      if (sel) view.overlays.floating = { ...sel, r: s.r0 + drag.dr, c: s.c0 + drag.dc };
      view.refresh();
      break;
    }
  }
});

function endDrag() {
  if (!drag) return;
  const d = drag;
  drag = null;
  switch (d.kind) {
    case 'place':
      app.requestConvert();
      app.notify();
      break;
    case 'region':
      app.setRegion(app.region, true);
      app.setTool('place');
      break;
    case 'pixel':
      app.pixelUp();
      break;
    case 'move':
      view.overlays.floating = null;
      app.moveSelection(d.dr, d.dc);
      view.refresh();
      break;
    case 'select':
      app.notify();
      break;
  }
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('pointerleave', () => app.setHover(null));

canvas.addEventListener('wheel', (e) => {
  if (!app.source || (app.tool !== 'place' && app.tab !== 'source')) return;
  e.preventDefault();
  const { x, y } = view.clientToLogical(e.clientX, e.clientY);
  const factor = Math.exp(-e.deltaY * 0.0015);
  app.setZoom(app.zoom * factor, { x: x * app.aspect, y });
}, { passive: false });

// ---- keyboard --------------------------------------------------------------------------------------------
window.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  const inField = t.matches('input[type="text"], input[type="number"], textarea, select');
  const mod = e.ctrlKey || e.metaKey;
  if (inField) return;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) app.redo(); else app.undo();
    return;
  }
  if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    app.redo();
    return;
  }
  const onCanvas = document.activeElement === canvas;
  if (app.tool === 'text' && onCanvas && !mod) {
    if (app.textKey(e)) e.preventDefault();
    return;
  }
  if (app.tool === 'select' && onCanvas) {
    if (mod && e.key.toLowerCase() === 'c') { if (app.copySelection()) e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'x') { if (app.cutSelection()) e.preventDefault(); return; }
    if (mod && e.key.toLowerCase() === 'v') { if (app.paste()) e.preventDefault(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { if (app.deleteSelection()) e.preventDefault(); return; }
    if (e.key === 'Escape') { app.selection = null; app.notify(); return; }
    const moves: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (moves[e.key] && app.selection) {
      e.preventDefault();
      app.moveSelection(...moves[e.key]);
    }
  }
});

// ---- paste and drag & drop -------------------------------------------------------------------------------
window.addEventListener('paste', (e) => {
  const t = e.target as HTMLElement;
  if (t.matches('input, textarea')) return;
  const items = e.clipboardData?.items ?? [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) {
        e.preventDefault();
        void app.loadImage(f, 'Pasted image');
        return;
      }
    }
  }
  const text = e.clipboardData?.getData('text') ?? '';
  const p = decodeHash(text);
  if (p) {
    e.preventDefault();
    app.importPage(p);
    app.flash('Page opened from the pasted link.');
  }
});

const dropHint = document.getElementById('drop-hint')!;
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  dropHint.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropHint.hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropHint.hidden = true;
  const f = e.dataTransfer?.files[0];
  if (!f) return;
  if (/\.ttix?$/i.test(f.name)) {
    app.importPage(fromTTI(new TextDecoder('latin1').decode(await f.arrayBuffer())));
  } else if (/\.bin$/i.test(f.name)) {
    app.importPage(fromBin(new Uint8Array(await f.arrayBuffer())));
  } else if (f.type.startsWith('image/')) {
    await app.loadImage(f, f.name);
  } else {
    app.flash('Drop an image, or a .tti or .bin page.');
  }
});

if (import.meta.env.DEV) (window as unknown as { app: App }).app = app;
