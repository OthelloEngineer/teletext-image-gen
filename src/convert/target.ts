import { CELL_H, CELL_W, PAGE_H, PAGE_W, PALETTE_RGB, SEXTANT_ROW_Y, SUB_COLS, SUB_ROWS } from '../teletext/constants';
import { SRGB8_TO_LINEAR, linearToOklab, linearToSrgb, srgbToLinear } from './colour';

export interface ImageAdjust {
  /** -1..1 */
  brightness: number;
  /** -1..1 */
  contrast: number;
  /** 0..3, 1 = unchanged */
  saturation: number;
  /** 0.3..3, 1 = unchanged; >1 brightens midtones */
  gamma: number;
  /** 0..2: unsharp mask strength at sextant resolution (brings out eyes, outlines, small details). */
  sharpen: number;
  /** Stretch the image's tonal range to full black..white before the other adjustments. */
  autoLevels: boolean;
}

export type Sampling = 'smooth' | 'crisp' | 'sharp';

export interface TargetOptions extends ImageAdjust {
  /**
   * smooth = area average (photos); crisp = majority colour of each sextant (flat art, logos – avoids blended
   * edge colours); sharp = centre sample (pixel art).
   */
  sampling: Sampling;
  /** Colour shown where the image does not cover the page (0-255 sRGB). */
  matte: readonly [number, number, number];
  /**
   * Crisp sampling only, 0..1: how strongly thin lines and small details win over the background colour.
   * 0 = plain majority vote; 0.5 = a colour wins a sextant from a third coverage; 1 = from a quarter.
   */
  lineWeight?: number;
  /**
   * Mosaic pixels with a fixed colour, drawn rather than sampled (mosaic letters): one palette index per
   * sextant (80 x 75), 255 = sample the image as usual.
   */
  paint?: Uint8Array;
}

/** The image to approximate, one colour per sextant pixel (80 x 75). */
export interface Target {
  lab: Float32Array;
  /** The same colours in linear RGB (0..1), used for tone-correct dithering. */
  lin: Float32Array;
  /** Fraction of each sextant pixel covered by the image (0..1). */
  coverage: Float32Array;
  /** Optional per-sextant importance weight (default 1 everywhere). Higher protects mosaic lettering. */
  weight?: Float32Array;
  /** Optional per-sextant bitmask of discouraged palette colours (keeps mosaic letter holes/gaps crisp). */
  forbid?: Uint8Array;
}

export const DEFAULT_ADJUST: ImageAdjust = { brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false };

const N = SUB_COLS * SUB_ROWS;
const PAL_LIN = PALETTE_RGB.map(([r, g, b]) => [SRGB8_TO_LINEAR[r], SRGB8_TO_LINEAR[g], SRGB8_TO_LINEAR[b]]);

function sextantRect(X: number, Y: number) {
  const row = Math.floor(Y / 3), sy = Y % 3;
  const x0 = (X >> 1) * CELL_W + (X & 1) * (CELL_W / 2);
  return { x0, x1: x0 + CELL_W / 2, y0: row * CELL_H + SEXTANT_ROW_Y[sy], y1: row * CELL_H + SEXTANT_ROW_Y[sy + 1] };
}

/**
 * Build the per-sextant target colours from a page-space RGBA raster (480 x 500: the placed image drawn
 * at the page's logical resolution, transparent where there is no image).
 */
export function buildTarget(rgba: Uint8ClampedArray, opts: TargetOptions): Target {
  const coverage = new Float32Array(N);
  const srgb = new Float32Array(N * 3); // gamma-encoded working copy, 0..1
  const matteLin = opts.matte.map((v) => SRGB8_TO_LINEAR[v | 0]);
  const votes = new Float32Array(8);

  // Crisp sampling: adjust pixels first, quantise to teletext colours, and favour locally thin strokes/hairlines.
  let crisp: { idx: Uint8Array; thin: Uint8Array } | null = null;
  const lw = Math.min(1, Math.max(0, opts.lineWeight ?? 0));
  const thinBoost = 1 + 2 * lw;
  if (opts.sampling === 'crisp') {
    crisp = crispColours(rgba, matteLin, opts, lw);
  }

  // ---- 1. sample ------------------------------------------------------------------------------------
  for (let Y = 0; Y < SUB_ROWS; Y++) {
    for (let X = 0; X < SUB_COLS; X++) {
      const { x0, x1, y0, y1 } = sextantRect(X, Y);
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      if (opts.sampling === 'sharp') {
        const i = (((y0 + y1) >> 1) * PAGE_W + ((x0 + x1) >> 1)) * 4;
        const al = rgba[i + 3] / 255;
        r = SRGB8_TO_LINEAR[rgba[i]] * al; g = SRGB8_TO_LINEAR[rgba[i + 1]] * al; b = SRGB8_TO_LINEAR[rgba[i + 2]] * al;
        a = al; n = 1;
      } else if (opts.sampling === 'crisp') {
        // Each pixel votes for its teletext colour, with locally thin strokes weighted higher.
        votes.fill(0);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const j = y * PAGE_W + x;
            votes[crisp!.idx[j]] += crisp!.thin[j] ? thinBoost : 1;
            a += rgba[j * 4 + 3] / 255; n++;
          }
        }
        let top = 0;
        for (let p = 1; p < 8; p++) if (votes[p] > votes[top]) top = p;
        const k = Y * SUB_COLS + X;
        srgb[k * 3] = PALETTE_RGB[top][0] / 255;
        srgb[k * 3 + 1] = PALETTE_RGB[top][1] / 255;
        srgb[k * 3 + 2] = PALETTE_RGB[top][2] / 255;
        coverage[k] = a / n;
        continue;
      } else {
        let empty = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * PAGE_W + x) * 4;
            const al = rgba[i + 3] / 255;
            r += SRGB8_TO_LINEAR[rgba[i]] * al;
            g += SRGB8_TO_LINEAR[rgba[i + 1]] * al;
            b += SRGB8_TO_LINEAR[rgba[i + 2]] * al;
            a += al;
            n++;
            if (al < 0.02) empty++;
          }
        }
        if (empty > 0 && empty < n) {
          // On the image's edge: blending with the matte would give an in-between colour that dithers into
          // a dotted border. Take whichever side covers more of the sextant instead.
          if (empty * 2 > n) { r = g = b = a = 0; } else { r *= n / a; g *= n / a; b *= n / a; a = n; }
        }
      }
      const cov = a / n;
      const k = Y * SUB_COLS + X;
      // premultiplied average composited over the matte colour
      srgb[k * 3] = linearToSrgb(r / n + matteLin[0] * (1 - cov));
      srgb[k * 3 + 1] = linearToSrgb(g / n + matteLin[1] * (1 - cov));
      srgb[k * 3 + 2] = linearToSrgb(b / n + matteLin[2] * (1 - cov));
      coverage[k] = cov;
    }
  }

  // ---- 2 & 3. auto levels + tone/colour adjustments (crisp already applied them before quantising) ---
  if (opts.sampling !== 'crisp') {
    let lo = 0, hi = 1;
    if (opts.autoLevels) {
      const lum: number[] = [];
      for (let k = 0; k < N; k++) {
        if (coverage[k] < 0.5) continue;
        lum.push(0.2126 * srgb[k * 3] + 0.7152 * srgb[k * 3 + 1] + 0.0722 * srgb[k * 3 + 2]);
      }
      if (lum.length > 20) {
        lum.sort((p, q) => p - q);
        lo = lum[Math.floor(lum.length * 0.01)];
        hi = lum[Math.floor(lum.length * 0.99)];
        if (hi - lo < 0.1) { lo = 0; hi = 1; }
      }
    }

    const contrastK = opts.contrast >= 0 ? 1 + opts.contrast * 2 : 1 + opts.contrast;
    for (let k = 0; k < N; k++) {
      for (let ch = 0; ch < 3; ch++) {
        let v = srgb[k * 3 + ch];
        if (opts.autoLevels && coverage[k] > 0) v = v + ((v - lo) / (hi - lo) - v) * coverage[k];
        if (opts.gamma !== 1) v = Math.pow(Math.max(0, v), 1 / opts.gamma);
        if (opts.contrast !== 0) v = (v - 0.5) * contrastK + 0.5;
        v += opts.brightness * 0.5;
        srgb[k * 3 + ch] = v;
      }
      if (opts.saturation !== 1) {
        const r = srgb[k * 3], g = srgb[k * 3 + 1], b = srgb[k * 3 + 2];
        const yv = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        srgb[k * 3] = yv + (r - yv) * opts.saturation;
        srgb[k * 3 + 1] = yv + (g - yv) * opts.saturation;
        srgb[k * 3 + 2] = yv + (b - yv) * opts.saturation;
      }
    }
  }

  // ---- 4. sharpen (unsharp mask on the sextant grid) -------------------------------------------------
  if (opts.sharpen > 0) {
    const src = srgb.slice();
    for (let Y = 0; Y < SUB_ROWS; Y++) {
      for (let X = 0; X < SUB_COLS; X++) {
        for (let ch = 0; ch < 3; ch++) {
          let sum = 0, wsum = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const y = Y + dy;
            if (y < 0 || y >= SUB_ROWS) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const x = X + dx;
              if (x < 0 || x >= SUB_COLS) continue;
              const w = (dx === 0 ? 2 : 1) * (dy === 0 ? 2 : 1);
              sum += src[(y * SUB_COLS + x) * 3 + ch] * w;
              wsum += w;
            }
          }
          const k = (Y * SUB_COLS + X) * 3 + ch;
          srgb[k] = src[k] + opts.sharpen * (src[k] - sum / wsum);
        }
      }
    }
  }

  // ---- 5. to linear + OKLab -----------------------------------------------------------------------------
  const lab = new Float32Array(N * 3);
  const lin = new Float32Array(N * 3);
  for (let k = 0; k < N; k++) {
    const r = srgbToLinear(Math.min(1, Math.max(0, srgb[k * 3])));
    const g = srgbToLinear(Math.min(1, Math.max(0, srgb[k * 3 + 1])));
    const b = srgbToLinear(Math.min(1, Math.max(0, srgb[k * 3 + 2])));
    lin[k * 3] = r; lin[k * 3 + 1] = g; lin[k * 3 + 2] = b;
    linearToOklab(r, g, b, lab, k * 3);
  }
  let weight: Float32Array | undefined;
  let forbid: Uint8Array | undefined;
  if (opts.paint) {
    weight = new Float32Array(N).fill(1);
    forbid = new Uint8Array(N);
    for (let k = 0; k < N; k++) {
      const p = opts.paint[k];
      if (p === 255) continue;
      const [r, g, b] = PAL_LIN[p];
      lin[k * 3] = r; lin[k * 3 + 1] = g; lin[k * 3 + 2] = b;
      linearToOklab(r, g, b, lab, k * 3);
      coverage[k] = 1;
      weight[k] = 12; // Keep mosaic letters intact rather than letting colour-change codes overwrite them.
      // Discourage drawing the letter's own ink colour in its immediate non-painted holes, gaps, and
      // 1-cell horizontal margin (prevents held mosaics from echoing a letter's edge right beside it).
      const X = k % SUB_COLS, Y = (k - X) / SUB_COLS;
      const bit = 1 << p;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = Y + dy;
        if (ny < 0 || ny >= SUB_ROWS) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = X + dx;
          if (nx < 0 || nx >= SUB_COLS) continue;
          const nk = ny * SUB_COLS + nx;
          if (opts.paint[nk] === 255) forbid[nk] |= bit;
        }
      }
    }
  }
  return { lab, lin, coverage, weight, forbid };
}

/**
 * Crisp sampling, per pixel: apply image adjustments, quantise to teletext colours, and preserve thin
 * strokes and hairlines against their local background (not a single global "paper" colour, so multi-colour
 * posters keep dark lines on coloured shapes as well as light lines on dark backgrounds).
 */
function crispColours(
  rgba: Uint8ClampedArray,
  matteLin: number[],
  opts: ImageAdjust,
  lw: number,
): { idx: Uint8Array; thin: Uint8Array } {
  const n = PAGE_W * PAGE_H;
  const pixR = new Float32Array(n), pixG = new Float32Array(n), pixB = new Float32Array(n);

  for (let j = 0, i = 0; j < n; j++, i += 4) {
    const al = rgba[i + 3] / 255;
    pixR[j] = linearToSrgb(SRGB8_TO_LINEAR[rgba[i]] * al + matteLin[0] * (1 - al));
    pixG[j] = linearToSrgb(SRGB8_TO_LINEAR[rgba[i + 1]] * al + matteLin[1] * (1 - al));
    pixB[j] = linearToSrgb(SRGB8_TO_LINEAR[rgba[i + 2]] * al + matteLin[2] * (1 - al));
  }

  let lo = 0, hi = 1;
  if (opts.autoLevels) {
    const hist = new Uint32Array(256);
    let total = 0;
    for (let j = 0; j < n; j++) {
      if (rgba[j * 4 + 3] < 128) continue;
      const lum = Math.min(255, Math.max(0, Math.round((0.2126 * pixR[j] + 0.7152 * pixG[j] + 0.0722 * pixB[j]) * 255)));
      hist[lum]++; total++;
    }
    if (total > 64) {
      let acc = 0, l0 = 0, h0 = 255;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (!l0 && acc >= total * 0.01) l0 = v;
        if (acc >= total * 0.99) { h0 = v; break; }
      }
      if (h0 - l0 >= 25) { lo = l0 / 255; hi = h0 / 255; }
    }
  }

  const contrastK = opts.contrast >= 0 ? 1 + opts.contrast * 2 : 1 + opts.contrast;
  const sqPal = PAL_LIN.map((c) => c.map(Math.sqrt));
  const idx = new Uint8Array(n);
  const WR = 0.3, WG = 0.59, WB = 0.11;

  for (let j = 0; j < n; j++) {
    let r = pixR[j], g = pixG[j], b = pixB[j];
    const cov = rgba[j * 4 + 3] / 255;
    if (opts.autoLevels && cov > 0) {
      r += ((r - lo) / (hi - lo) - r) * cov;
      g += ((g - lo) / (hi - lo) - g) * cov;
      b += ((b - lo) / (hi - lo) - b) * cov;
    }
    if (opts.gamma !== 1) {
      r = Math.pow(Math.max(0, r), 1 / opts.gamma);
      g = Math.pow(Math.max(0, g), 1 / opts.gamma);
      b = Math.pow(Math.max(0, b), 1 / opts.gamma);
    }
    if (opts.contrast !== 0) {
      r = (r - 0.5) * contrastK + 0.5;
      g = (g - 0.5) * contrastK + 0.5;
      b = (b - 0.5) * contrastK + 0.5;
    }
    if (opts.brightness !== 0) {
      const db = opts.brightness * 0.5;
      r += db; g += db; b += db;
    }
    if (opts.saturation !== 1) {
      const yv = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = yv + (r - yv) * opts.saturation;
      g = yv + (g - yv) * opts.saturation;
      b = yv + (b - yv) * opts.saturation;
    }
    r = r < 0 ? 0 : r > 1 ? 1 : r;
    g = g < 0 ? 0 : g > 1 ? 1 : g;
    b = b < 0 ? 0 : b > 1 ? 1 : b;
    pixR[j] = r; pixG[j] = g; pixB[j] = b;

    const cr = Math.sqrt(srgbToLinear(r)), cg = Math.sqrt(srgbToLinear(g)), cb = Math.sqrt(srgbToLinear(b));
    let best = 0, bd = Infinity;
    for (let p = 0; p < 8; p++) {
      const dr = cr - sqPal[p][0], dg = cg - sqPal[p][1], db = cb - sqPal[p][2];
      const d = dr * dr * WR + dg * dg * WG + db * db * WB;
      if (d < bd) { bd = d; best = p; }
    }
    idx[j] = best;
  }

  const thin = new Uint8Array(n);
  if (lw <= 0) return { idx, thin };

  // Summed-area tables over the 480x500 raster for O(1) local colour histograms & mean RGB.
  const W1 = PAGE_W + 1;
  const satCount = Array.from({ length: 8 }, () => new Int32Array(W1 * (PAGE_H + 1)));
  const satR = new Float64Array(W1 * (PAGE_H + 1));
  const satG = new Float64Array(W1 * (PAGE_H + 1));
  const satB = new Float64Array(W1 * (PAGE_H + 1));
  for (let y = 0; y < PAGE_H; y++) {
    for (let x = 0; x < PAGE_W; x++) {
      const j = y * PAGE_W + x;
      const c = idx[j];
      const o = (y + 1) * W1 + (x + 1);
      for (let p = 0; p < 8; p++) {
        satCount[p][o] = satCount[p][o - 1] + satCount[p][o - W1] - satCount[p][o - W1 - 1] + (c === p ? 1 : 0);
      }
      satR[o] = satR[o - 1] + satR[o - W1] - satR[o - W1 - 1] + pixR[j];
      satG[o] = satG[o - 1] + satG[o - W1] - satG[o - W1 - 1] + pixG[j];
      satB[o] = satB[o - 1] + satB[o - W1] - satB[o - W1 - 1] + pixB[j];
    }
  }

  const pal = PALETTE_RGB.map((c) => c.map((v) => v / 255));
  const thr = 1 / (2 + 2 * lw); // ~0.357 at lw=0.4: faint anti-aliased hairlines still count
  const R = 7; // 15x15 local window (~2.5 sextants wide)
  const promoted = idx.slice();

  for (let y = 0; y < PAGE_H; y++) {
    const y0 = Math.max(0, y - R), y1 = Math.min(PAGE_H, y + R + 1);
    for (let x = 0; x < PAGE_W; x++) {
      const j = y * PAGE_W + x;
      if (rgba[j * 4 + 3] < 128) continue;
      const x0 = Math.max(0, x - R), x1 = Math.min(PAGE_W, x + R + 1);
      const area = (x1 - x0) * (y1 - y0);
      const c = idx[j];
      let dom = 0, domCnt = -1, cCnt = 0;
      for (let p = 0; p < 8; p++) {
        const s = satCount[p];
        const cnt = s[y1 * W1 + x1] - s[y0 * W1 + x1] - s[y1 * W1 + x0] + s[y0 * W1 + x0];
        if (cnt > domCnt) { domCnt = cnt; dom = p; }
        if (p === c) cCnt = cnt;
      }
      if (c !== dom && cCnt < area * 0.42) {
        // Locally thin feature (minority stroke in its neighbourhood).
        thin[j] = 1;
      } else if (c === dom && domCnt > area * 0.72) {
        // Inside a flat local region: catch sub-pixel anti-aliased hairlines that snapped to the background.
        const bgR = (satR[y1 * W1 + x1] - satR[y0 * W1 + x1] - satR[y1 * W1 + x0] + satR[y0 * W1 + x0]) / area;
        const bgG = (satG[y1 * W1 + x1] - satG[y0 * W1 + x1] - satG[y1 * W1 + x0] + satG[y0 * W1 + x0]) / area;
        const bgB = (satB[y1 * W1 + x1] - satB[y0 * W1 + x1] - satB[y1 * W1 + x0] + satB[y0 * W1 + x0]) / area;
        const vr = pixR[j] - bgR, vg = pixG[j] - bgG, vb = pixB[j] - bgB;
        const dev2 = WR * vr * vr + WG * vg * vg + WB * vb * vb;
        if (dev2 > 0.04) {
          let bq = c, ba = 0, br = Infinity;
          for (let q = 0; q < 8; q++) {
            if (q === c) continue;
            const dr = pal[q][0] - bgR, dg = pal[q][1] - bgG, db = pal[q][2] - bgB;
            const l2 = WR * dr * dr + WG * dg * dg + WB * db * db;
            if (l2 < 0.08) continue;
            const a = Math.min(1, Math.max(0, (WR * vr * dr + WG * vg * dg + WB * vb * db) / l2));
            const er = vr - a * dr, eg = vg - a * dg, eb = vb - a * db;
            const err = WR * er * er + WG * eg * eg + WB * eb * eb;
            if (err < br - 1e-6) { br = err; ba = a; bq = q; }
          }
          if (ba >= thr && br < dev2 * 0.15 && bq !== c) {
            promoted[j] = bq;
            thin[j] = 1;
          }
        }
      }
    }
  }

  // Grow only thin strokes into non-thin covered neighbours so hairlines survive without eroding flat shapes.
  const rad = Math.round(lw * 2);
  const outIdx = promoted.slice();
  if (rad > 0) {
    for (let y = 0; y < PAGE_H; y++) {
      for (let x = 0; x < PAGE_W; x++) {
        const j = y * PAGE_W + x;
        if (rgba[j * 4 + 3] < 128 || thin[j]) continue;
        let found = -1;
        for (let dy = -rad; dy <= rad && found < 0; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= PAGE_H) continue;
          for (let dx = -rad; dx <= rad; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= PAGE_W) continue;
            const jj = yy * PAGE_W + xx;
            if (thin[jj]) { found = promoted[jj]; break; }
          }
        }
        if (found >= 0) outIdx[j] = found;
      }
    }
  }

  return { idx: outIdx, thin };
}
