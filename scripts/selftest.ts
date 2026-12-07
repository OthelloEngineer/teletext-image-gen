// Self tests: format round trips, and that the converter's internal display model (DP costs) agrees
// with what the Level 1 decoder actually shows – this catches set-at/set-after and hold-mosaic mistakes.
import { COLS, PAGE_H, PAGE_W, ROWS, SUB_COLS, codeToSextant } from '../src/teletext/constants';
import { decodePage } from '../src/teletext/decode';
import { decodeHash, encodeHash, fromTTI, toTTI } from '../src/teletext/formats';
import { PALETTE_LAB } from '../src/convert/colour';
import { buildTarget, type Target } from '../src/convert/target';
import { convertImage } from '../src/convert/convert';
import { alignLetterCentres, mosaicLetterPixels } from '../src/convert/lettering';
import { extractBrightInkBands, textColours } from '../src/ocr/ocr';

let failures = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' – ' + detail : ''}`);
  if (!ok) failures++;
}

// ---- formats -------------------------------------------------------------------------------------------
const rnd = (() => { let s = 12345; return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); })();
const page = new Uint8Array(ROWS * COLS).map(() => Math.floor(rnd() * 128));
const hash = encodeHash(page);
check('hash length', hash.length === 2 + 1167, String(hash.length));
check('hash round trip', decodeHash(hash)!.every((v, i) => v === page[i]));
check('hash from full URL', decodeHash('https://zxnet.co.uk/teletext/editor/#' + hash + ':PN=100')!.every((v, i) => v === page[i]));
const tti = fromTTI(toTTI(page, { includeRow0: true }));
check('tti round trip', tti.every((v, i) => v === page[i]));
// edit.tf's blank page hash starts with 0: and only 'g' groups? A blank page is all spaces (0x20 = 0100000).
check('blank page hash prefix', encodeHash(new Uint8Array(1000).fill(0x20)).startsWith('0:QIECBAgQIECBAgQIECBAgQIECBAgQIECBAgQIECBAgQ'));

// ---- DP model vs decoder ---------------------------------------------------------------------------
const SPW = [0.15, 0.15, 0.2, 0.2, 0.15, 0.15];
function displayedCost(p: Uint8Array, t: Target, lw: number, cw: number, row0: number): number {
  const attrs = decodePage(p);
  let sum = 0;
  for (let r = row0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const a = attrs[r][c];
      const bits = a.mosaic ? codeToSextant(a.show) : 0;
      for (let sp = 0; sp < 6; sp++) {
        const col = bits & (1 << sp) ? a.fg : a.bg;
        const k = ((r * 3 + (sp >> 1)) * SUB_COLS + c * 2 + (sp & 1)) * 3;
        const dL = t.lab[k] - PALETTE_LAB[col * 3], dA = t.lab[k + 1] - PALETTE_LAB[col * 3 + 1], dB = t.lab[k + 2] - PALETTE_LAB[col * 3 + 2];
        sum += SPW[sp] * (lw * dL * dL + cw * (dA * dA + dB * dB));
      }
    }
  }
  return sum;
}

function randomRaster(kind: number): Uint8ClampedArray {
  const px = new Uint8ClampedArray(PAGE_W * PAGE_H * 4);
  for (let y = 0; y < PAGE_H; y++) for (let x = 0; x < PAGE_W; x++) {
    const i = (y * PAGE_W + x) * 4;
    if (kind === 0) { // blocky random colours
      const bx = Math.floor(x / 17), by = Math.floor(y / 13);
      const h = (bx * 7919 + by * 104729) % 8;
      px[i] = h & 1 ? 255 : 0; px[i + 1] = h & 2 ? 255 : 0; px[i + 2] = h & 4 ? 255 : 0;
    } else { // smooth gradient with noise
      px[i] = (x / PAGE_W) * 255; px[i + 1] = (y / PAGE_H) * 255; px[i + 2] = rnd() * 255;
    }
    px[i + 3] = 255;
  }
  return px;
}

for (const kind of [0, 1]) {
  for (const hold of [false, true]) {
    const t = buildTarget(randomRaster(kind), { sampling: 'smooth', matte: [0, 0, 0], brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false });
    const t0 = performance.now();
    const res = convertImage(t, { region: { col: 0, row: 0, cols: 40, rows: 25 }, dither: 'none', ditherStrength: 1, allowHold: hold, colours: 0xff, lightnessWeight: 1, chromaWeight: 2 });
    const ms = performance.now() - t0;
    const disp = displayedCost(res.page, t, 1, 2, 0);
    const rel = Math.abs(disp - res.error) / Math.max(1e-6, disp);
    check(`DP cost matches decoder (image ${kind}, hold ${hold})`, rel < 1e-3, `dp=${res.error.toFixed(4)} shown=${disp.toFixed(4)} (${ms.toFixed(0)}ms)`);
  }
}

// Hold should never make things worse.
{
  const t = buildTarget(randomRaster(0), { sampling: 'smooth', matte: [0, 0, 0], brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false });
  const a = convertImage(t, { region: { col: 0, row: 0, cols: 40, rows: 25 }, dither: 'none', ditherStrength: 1, allowHold: false, colours: 0xff });
  const b = convertImage(t, { region: { col: 0, row: 0, cols: 40, rows: 25 }, dither: 'none', ditherStrength: 1, allowHold: true, colours: 0xff });
  check('hold mosaics reduce error', b.error <= a.error + 1e-6, `${a.error.toFixed(3)} -> ${b.error.toFixed(3)}`);
}

// Locks are respected.
{
  const t = buildTarget(randomRaster(1), { sampling: 'smooth', matte: [0, 0, 0], brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false });
  const text = 'HELLO';
  const locks = [...text].map((ch, i) => ({ row: 5, col: 10 + i, code: ch.charCodeAt(0), mode: 'alpha' as const, fg: 3 }));
  const res = convertImage(t, { region: { col: 0, row: 0, cols: 40, rows: 25 }, dither: 'floyd', ditherStrength: 1, allowHold: true, colours: 0xff, locks });
  const attrs = decodePage(res.page);
  const ok = [...text].every((ch, i) => {
    const a = attrs[5][10 + i];
    return a.show === ch.charCodeAt(0) && !a.mosaic && a.fg === 3;
  });
  check('locked yellow text survives conversion', ok, Array.from(res.page.slice(5 * 40, 6 * 40)).map((v) => v.toString(16).padStart(2, '0')).join(' '));
}

// Double height rows: code in column 0, stretched cells, hidden row below, text survives.
{
  const t = buildTarget(randomRaster(0), { sampling: 'smooth', matte: [0, 0, 0], brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false });
  const text = 'BIG';
  const locks = [...text].map((ch, i) => ({ row: 8, col: 12 + i, code: ch.charCodeAt(0), mode: 'alpha' as const, fg: 6 }));
  const res = convertImage(t, { region: { col: 0, row: 0, cols: 40, rows: 25 }, dither: 'floyd', ditherStrength: 1, allowHold: true, colours: 0xff, locks, doubleHeightRows: [8] });
  const attrs = decodePage(res.page);
  const okCode = res.page[8 * 40] === 0x0d;
  const okText = [...text].every((ch, i) => attrs[8][12 + i].show === ch.charCodeAt(0) && attrs[8][12 + i].dh === 1 && attrs[8][12 + i].fg === 6);
  const okHidden = attrs[9].every((a) => a.hiddenByDH) && res.page.slice(9 * 40, 10 * 40).every((v) => v === 0x20);
  check('double height row', okCode && okText && okHidden, `code=${okCode} text=${okText} hidden=${okHidden}`);
}

// Dithering must not change mosaics that a Hold Mosaics cell repeats, or cells whose two colours are the
// same (this once turned white areas into black bars). With pattern dithering nothing spreads between
// cells, so a cell that should be pure white must show pure white whenever the undithered page does.
{
  const px = new Uint8ClampedArray(PAGE_W * PAGE_H * 4).fill(255);
  const SY = [0, 6, 14];
  const box = (X: number, Y: number, w: number, hgt: number, rgb: number[]) => {
    const x0 = X * 6, x1 = Math.min(PAGE_W, (X + w) * 6);
    const y0 = Math.floor(Y / 3) * 20 + SY[Y % 3], Y1 = Y + hgt, y1 = Math.min(PAGE_H, Math.floor(Y1 / 3) * 20 + SY[Y1 % 3]);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * PAGE_W + x) * 4; px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2]; }
  };
  for (let k = 0; k < 120; k++) {
    box(2 + Math.floor(rnd() * 76), Math.floor(rnd() * 74), 1 + Math.floor(rnd() * 3), 1 + Math.floor(rnd() * 3), k % 3 ? [0, 0, 0] : [255, 0, 0]);
  }
  const t = buildTarget(px, { sampling: 'smooth', matte: [0, 0, 0], brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false });
  const whiteWrong = (p: Uint8Array) => {
    const attrs = decodePage(p);
    let n = 0;
    for (let r = 0; r < ROWS; r++) for (let c = 1; c < COLS; c++) {
      let white = true;
      for (let sp = 0; sp < 6; sp++) if (t.lab[((r * 3 + (sp >> 1)) * SUB_COLS + c * 2 + (sp & 1)) * 3] < 0.999) white = false;
      if (!white) continue;
      const a = attrs[r][c];
      const bits = a.mosaic ? codeToSextant(a.show) : 0;
      for (let sp = 0; sp < 6; sp++) if ((bits & (1 << sp) ? a.fg : a.bg) !== 7) { n++; break; }
    }
    return n;
  };
  const opts = { region: { col: 0, row: 0, cols: 40, rows: 25 }, ditherStrength: 1, allowHold: true, colours: 0xff };
  const plain = whiteWrong(convertImage(t, { ...opts, dither: 'none' }).page);
  const dithered = whiteWrong(convertImage(t, { ...opts, dither: 'ordered' }).page);
  check('dithering keeps white areas white', dithered <= plain, `wrong cells: ${plain} undithered, ${dithered} dithered`);
}

// Mosaic letters: drawn onto the mosaic grid, a black-on-white line converts exactly.
{
  // A white page with a black emblem next to the lettering, so thin-line thickening is in play.
  const px = new Uint8ClampedArray(PAGE_W * PAGE_H * 4).fill(255);
  for (let y = 300; y < 370; y++) for (let x = 100; x < 380; x += 9) { const i = (y * PAGE_W + x) * 4; px[i] = px[i + 1] = px[i + 2] = 0; }
  const want = new Set<number>();
  const paint = new Uint8Array(SUB_COLS * 75).fill(255);
  for (const { X, Y } of mosaicLetterPixels('BREWING CO.', { x0: 60, y0: 382, x1: 420, y1: 425 }, null)) {
    want.add(Y * SUB_COLS + X);
    paint[Y * SUB_COLS + X] = 0;
  }
  const t = buildTarget(px, { sampling: 'crisp', lineWeight: 0.4, matte: [255, 255, 255], brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false, paint });
  const attrs = decodePage(convertImage(t, { region: { col: 0, row: 1, cols: 40, rows: 24 }, dither: 'none', ditherStrength: 1, allowHold: true, colours: 0xff }).page);
  let wrong = 0;
  for (let r = 19; r < 23; r++) for (let c = 1; c < COLS; c++) {
    const a = attrs[r][c];
    const bits = a.mosaic ? codeToSextant(a.show) : 0;
    for (let sp = 0; sp < 6; sp++) {
      const shown = bits & (1 << sp) ? a.fg : a.bg;
      const black = want.has((r * 3 + (sp >> 1)) * SUB_COLS + c * 2 + (sp & 1));
      if ((shown === 0) !== black) wrong++;
    }
  }
  check('mosaic letters convert exactly', want.size > 100 && wrong === 0, `${want.size} letter pixels, ${wrong} wrong`);
  const c = alignLetterCentres('BREWING CO.', [...'BREWINGCO'].map((ch, i) => ({ ch, x0: 60 + i * 40, x1: 90 + i * 40 })));
  check('edited text keeps recognised letter positions', !!c && c[0] === 75 && c[8] === 395 && c[9] === 435, String(c));
}

// Crisp sampling on dark-background flat art: muted red regions stay red (not promoted to white) and
// thin dark strokes inside them survive alongside thin light strokes on the dark background.
{
  const px = new Uint8ClampedArray(PAGE_W * PAGE_H * 4);
  for (let y = 0; y < PAGE_H; y++) for (let x = 0; x < PAGE_W; x++) {
    const i = (y * PAGE_W + x) * 4;
    let r = 75, g = 39, b = 29; // dark brown background
    if (x >= 40 && x < 200 && y >= 100 && y < 300) {
      r = 153; g = 82; b = 63; // muted terracotta region
      if (Math.abs(x - 120) <= 1 && y >= 130 && y < 270) { r = 75; g = 39; b = 29; } // thin dark line inside terracotta
    }
    if (x >= 240 && x < 420 && Math.abs(y - 180) <= 1) { r = 254; g = 247; b = 178; } // thin cream line on dark bg
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
  }
  const t = buildTarget(px, { sampling: 'crisp', lineWeight: 0.4, matte: [0, 0, 0], brightness: 0, contrast: 0, saturation: 1.8, gamma: 1, sharpen: 0, autoLevels: false });
  const palAt = (X: number, Y: number) => {
    const k = (Y * SUB_COLS + X) * 3;
    return (t.lin[k] > 0.5 ? 1 : 0) | (t.lin[k + 1] > 0.5 ? 2 : 0) | (t.lin[k + 2] > 0.5 ? 4 : 0);
  };
  const redInterior = palAt(14, 30) === 1;
  const darkStrokeOnRed = palAt(20, 30) === 0;
  const yellowLineOnDark = palAt(55, 27) === 3;
  check('crisp keeps muted shapes and bidirectional thin lines', redInterior && darkStrokeOnRed && yellowLineOnDark,
    `interior=${palAt(14, 30)} darkOnRed=${palAt(20, 30)} yellowOnDark=${palAt(55, 27)}`);
}

// Bright-ink OCR band extractor finds light text on dark backgrounds and strips wide graphic frames.
{
  const w = 240, h = 120;
  const px = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { px[i * 4] = 60; px[i * 4 + 1] = 35; px[i * 4 + 2] = 28; px[i * 4 + 3] = 255; }
  const fillRect = (x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4; px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2];
    }
  };
  // Wide top frame bar (should be stripped)
  fillRect(30, 12, 210, 16, [254, 247, 178]);
  // 5 letter-sized blocks in a horizontal band (should be kept as 1 band)
  for (let k = 0; k < 5; k++) fillRect(50 + k * 26, 36, 66 + k * 26, 60, [254, 247, 178]);
  // Wide solid ribbon at bottom (should be stripped)
  fillRect(20, 88, 220, 108, [254, 247, 178]);
  const res = extractBrightInkBands(px, w, h);
  const tc = textColours({ data: px, width: w, height: h }, { x0: 50, y0: 36, x1: 170, y1: 60 });
  check('bright-ink OCR band extraction strips frames and keeps text', !!res && res.bands.length === 1 && tc.ink === 3,
    `bands=${res?.bands.length ?? 0} ink=${tc.ink}`);
}

if (failures) {
  console.log(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nall good');
