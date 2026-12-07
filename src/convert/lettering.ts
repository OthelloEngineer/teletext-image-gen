import { PAGE_H, PAGE_W, SEXTANT_ROW_Y, SUB_COLS, SUB_ROWS } from '../teletext/constants';
import { SMALL_GLYPH_ROWS } from '../teletext/glyphs5x9';
import { charToCode } from '../teletext/charmap';

/**
 * "Mosaic letters": lettering redrawn on the mosaic grid with the teletext character generator's own 5x9
 * dot-matrix font, one mosaic pixel per dot (or 2x2, 3x3... for bigger lettering). Small or dense letters
 * (a serif W, say) turn into blobs when an image is sampled down to mosaic pixels; drawn letters stay
 * crisp, keep the original's size, place and colour, and can be black, which teletext text can't.
 */

/** A box in page logical pixels (480 x 500). */
export interface PxBox { x0: number; y0: number; x1: number; y1: number }

/** Glyph rows used: the capital height (rows 1-7 of the 6x10 cell) plus descenders (rows 8-9). */
const CAP_ROWS = 7;
const SEXTANT_H = 20 / 3;

/** Fractional sextant row of a logical y coordinate (sextant rows are 6, 8 and 6 pixels tall). */
function yToSextantRow(y: number): number {
  const r = Math.floor(y / 20), t = y - r * 20;
  const sy = t < SEXTANT_ROW_Y[1] ? t / 6 : t < SEXTANT_ROW_Y[2] ? 1 + (t - 6) / 8 : 2 + (t - 14) / 6;
  return r * 3 + sy;
}

/** How many mosaic pixels per dot for lettering of this capital height (logical pixels). */
export function mosaicLetterScale(capHeightPx: number): number {
  return Math.max(1, Math.round(capHeightPx / SEXTANT_H / CAP_ROWS));
}

/**
 * The mosaic pixels (sextant column X 0..79, row Y 0..74) to fill to draw `text` over `box`.
 * @param box the lettering's box; its height is the capital height (or, with descenders, down to them)
 * @param centres the centre x of each non-space character, if known (from text recognition); otherwise
 *   the characters are spread evenly across the box
 */
export function mosaicLetterPixels(text: string, box: PxBox, centres: number[] | null): { X: number; Y: number }[] {
  const descenders = /[gjpqy,;]/.test(text);
  const capPx = (box.y1 - box.y0) * (descenders ? CAP_ROWS / 9 : 1);
  const s = mosaicLetterScale(capPx);
  const top = Math.round(yToSextantRow(box.y0 + capPx / 2) - (CAP_ROWS * s) / 2);

  const chars = [...text];
  const visible = chars.filter((c) => c !== ' ');
  const useCentres = centres && centres.length === visible.length;
  const advance = (box.x1 - box.x0) / Math.max(1, chars.length);

  const placed: { code: number; left: number; minGx: number; maxGx: number }[] = [];
  let prevRight = -Infinity, k = 0, pushed = false;
  chars.forEach((ch, i) => {
    if (ch === ' ') return;
    const cx = useCentres ? centres![k] : box.x0 + (i + 0.5) * advance;
    k++;
    const code = charToCode(ch);
    if (code === null || code < 0x20 || code > 0x7f) return;
    // Measure each glyph's ink columns (1..5) so narrow letters (I, l, .) pack cleanly when crowded.
    let minGx = 5, maxGx = 1;
    for (let gy = 1; gy < 10; gy++) {
      const bits = SMALL_GLYPH_ROWS[(code - 0x20) * 10 + gy];
      for (let gx = 1; gx < 6; gx++) {
        if (bits & (1 << (5 - gx))) { if (gx < minGx) minGx = gx; if (gx > maxGx) maxGx = gx; }
      }
    }
    if (minGx > maxGx) { minGx = 1; maxGx = 5; }
    const gw = maxGx - minGx + 1;
    let left = Math.round(cx / 6 - (gw * s) / 2);
    if (left < prevRight + s) { left = prevRight + s; pushed = true; }
    prevRight = left + gw * s;
    placed.push({ code, left, minGx, maxGx });
  });

  // If crowding pushed the line rightward, re-centre it on the original lettering box.
  let shift = 0;
  if (pushed && placed.length) {
    const actualLeft = placed[0].left, actualRight = prevRight;
    const desiredCentre = ((box.x0 + box.x1) / 2) / 6;
    shift = Math.round(desiredCentre - (actualLeft + actualRight) / 2);
    if (actualLeft + shift < 0) shift = -actualLeft;
    if (actualRight + shift > SUB_COLS) shift = SUB_COLS - actualRight;
  }

  const out: { X: number; Y: number }[] = [];
  for (const pl of placed) {
    for (let gy = 1; gy < 10; gy++) {
      const bits = SMALL_GLYPH_ROWS[(pl.code - 0x20) * 10 + gy];
      if (!bits) continue;
      for (let gx = pl.minGx; gx <= pl.maxGx; gx++) {
        if (!(bits & (1 << (5 - gx)))) continue;
        for (let dy = 0; dy < s; dy++) {
          for (let dx = 0; dx < s; dx++) {
            const X = pl.left + shift + (gx - pl.minGx) * s + dx;
            const Y = top + (gy - 1) * s + dy;
            if (X >= 0 && X < SUB_COLS && Y >= 0 && Y < SUB_ROWS) out.push({ X, Y });
          }
        }
      }
    }
  }
  return out;
}

/** The logical-pixel rectangle of a mosaic pixel. */
export function sextantPxRect(X: number, Y: number): { x: number; y: number; w: number; h: number } {
  const r = Math.floor(Y / 3), sy = Y % 3;
  return { x: X * 6, y: r * 20 + SEXTANT_ROW_Y[sy], w: 6, h: SEXTANT_ROW_Y[sy + 1] - SEXTANT_ROW_Y[sy] };
}

/**
 * Centre x of each non-space character of `text`, taken from the recognised letters where the text still
 * matches them (so editing a line, e.g. adding a missed full stop, keeps the other letters in place) and
 * spread between or beyond them elsewhere. Null when nothing matches.
 */
export function alignLetterCentres(text: string, letters: { ch: string; x0: number; x1: number }[]): number[] | null {
  const vis = [...text].filter((c) => c !== ' ');
  const n = vis.length, m = letters.length;
  if (!n || !m) return null;
  const eq = (i: number, j: number) => vis[i].toLowerCase() === letters[j].ch.toLowerCase();
  // longest common subsequence
  const L = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = eq(i, j) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const centres = new Array<number>(n).fill(NaN);
  const matched: number[] = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (eq(i, j)) { centres[i] = (letters[j].x0 + letters[j].x1) / 2; matched.push(i); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  if (!matched.length) return null;
  const widths = letters.map((l) => l.x1 - l.x0).sort((a, b) => a - b);
  const first = matched[0], last = matched[matched.length - 1];
  const advance = last > first ? (centres[last] - centres[first]) / (last - first) : widths[widths.length >> 1] * 1.15;
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(centres[i])) continue;
    const p = matched.filter((k) => k < i).pop(), q = matched.find((k) => k > i);
    if (p !== undefined && q !== undefined) centres[i] = centres[p] + ((centres[q] - centres[p]) * (i - p)) / (q - p);
    else if (p !== undefined) centres[i] = centres[p] + advance * (i - p);
    else centres[i] = centres[q!] - advance * (q! - i);
  }
  return centres;
}

/**
 * Paint out a text line's original lettering (and any immediate drop shadow) in a 480x500 RGBA raster
 * using the local background directly above and below each column, skipping pixels that look like the
 * lettering's own ink colour (e.g. decorative brackets or adjacent lines). This preserves multi-colour
 * artwork behind the text instead of punching a flat single-colour rectangle through it.
 */
export function paintOutTextRect(
  rgba: Uint8ClampedArray,
  box: PxBox,
  fallbackBg: readonly [number, number, number],
  inkRgb?: readonly [number, number, number],
): void {
  const rx0 = Math.max(0, Math.floor(box.x0));
  const ry0 = Math.max(0, Math.floor(box.y0));
  const rx1 = Math.min(PAGE_W - 1, Math.ceil(box.x1));
  const ry1 = Math.min(PAGE_H - 1, Math.ceil(box.y1));
  if (rx1 < rx0 || ry1 < ry0) return;

  const isInk = (r: number, g: number, b: number) => {
    if (!inkRgb) return false;
    const dInk = (r - inkRgb[0]) ** 2 + (g - inkRgb[1]) ** 2 + (b - inkRgb[2]) ** 2;
    const dBg = (r - fallbackBg[0]) ** 2 + (g - fallbackBg[1]) ** 2 + (b - fallbackBg[2]) ** 2;
    return dInk < dBg * 0.5 && dInk < 60 * 60 * 3;
  };

  const sampleBorder = (x: number, startY: number, dir: -1 | 1): [number, number, number] | null => {
    for (let step = 1; step <= 6; step++) {
      const y = startY + dir * step;
      if (y < 0 || y >= PAGE_H) break;
      const i = (y * PAGE_W + x) * 4;
      if (rgba[i + 3] < 128) continue;
      if (!isInk(rgba[i], rgba[i + 1], rgba[i + 2])) return [rgba[i], rgba[i + 1], rgba[i + 2]];
    }
    return null;
  };

  for (let x = rx0; x <= rx1; x++) {
    const top = sampleBorder(x, ry0, -1);
    const bot = sampleBorder(x, ry1, 1);
    const c0 = top ?? bot ?? fallbackBg;
    const c1 = bot ?? top ?? fallbackBg;
    const span = Math.max(1, ry1 - ry0);
    for (let y = ry0; y <= ry1; y++) {
      const t = (y - ry0) / span;
      const di = (y * PAGE_W + x) * 4;
      if (rgba[di + 3] < 128) continue;
      rgba[di] = Math.round(c0[0] * (1 - t) + c1[0] * t);
      rgba[di + 1] = Math.round(c0[1] * (1 - t) + c1[1] * t);
      rgba[di + 2] = Math.round(c0[2] * (1 - t) + c1[2] * t);
    }
  }
}
