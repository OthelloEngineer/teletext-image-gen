/**
 * Image -> Level 1 teletext conversion.
 *
 * Each row is converted independently (Level 1 attributes reset at the start of every row) with a
 * dynamic program over the decoder state: foreground colour, background colour, hold-mosaics on/off and
 * the currently held mosaic. Every cell is either a mosaic character or a spacing attribute (which costs
 * the cell, but may display the held mosaic), so the DP finds the cheapest placement of colour changes.
 * Afterwards an optional dithering pass re-chooses the sextant bits of each mosaic cell between its
 * chosen foreground/background pair, diffusing the error to neighbouring sextants and the rows below.
 */
import { COLS, ROWS, SPACE, SUB_COLS, SUB_ROWS, codeToSextant, isMosaicGraphic, sextantToCode } from '../teletext/constants';
import { decodeRow } from '../teletext/decode';
import { GLYPH_ROWS } from '../teletext/glyphs';
import { PALETTE_LAB, PALETTE_LIN, linearToOklab } from './colour';
import type { Target } from './target';

export type DitherMode = 'none' | 'floyd' | 'atkinson' | 'ordered';

export interface Region {
  col: number;
  row: number;
  cols: number;
  rows: number;
}

/** A cell whose content is fixed (e.g. detected text, or existing content outside the image area). */
export interface Lock {
  row: number;
  col: number;
  code: number;
  /** Required decoder mode at this cell (printable characters must be text or graphics). */
  mode?: 'alpha' | 'mosaic';
  /** Required foreground colour (1..7) at this cell. */
  fg?: number;
}

export interface ConvertOptions {
  region: Region;
  dither: DitherMode;
  /** 0..1 */
  ditherStrength: number;
  /** Allow the Hold Mosaics trick (colour changes that show the previous mosaic instead of a gap). */
  allowHold: boolean;
  /** Bit mask of allowed colours (bit i = colour i). Black background is always available. */
  colours: number;
  /** Weight of lightness errors. */
  lightnessWeight?: number;
  /** Weight of colour (chroma/hue) errors; >1 keeps dull colours from snapping to bright teletext colours. */
  chromaWeight?: number;
  /** Penalty for visible dither noise between two colours (complementary colour pairs are penalised most). */
  ditherNoise?: number;
  /** Fraction of the colour (chroma) error that error diffusion carries on; lightness error is always carried fully. */
  chromaDiffusion?: number;
  /**
   * Tone space for dithering: values are diffused as linear^(1/ditherGamma). 1 = physically linear light
   * (accurate from a distance but dark-looking at teletext resolution), 2.2 = sRGB-like (brighter).
   */
  ditherGamma?: number;
  /** Existing page: rows outside the region are copied from it. */
  base?: ArrayLike<number>;
  /** Keep non-blank cells of the base page that lie left/right of the region (in region rows). */
  keepOutside?: boolean;
  locks?: Lock[];
  /**
   * Rows shown in double height (e.g. for large text). Each such row gets a Double Height code in column 0,
   * its mosaics are stretched over two rows, and the row below it is left blank (decoders don't show it).
   */
  doubleHeightRows?: number[];
}

// ---- State space -------------------------------------------------------------------------------------
// Mosaic states: fg 1..7 (fi = fg-1), bg 0..7, hold 0/1, held sextant 0..63.
// Alpha states:  fg 1..7, bg 0..7, hold 0/1 (held is always "space" in alpha mode).
const NM = 7 * 8 * 2 * 64; // 7168
const NA = 7 * 8 * 2; // 112
const NS = NM + NA;
const INF = 1e30;
/**
 * A tiny cost per control code: among layouts that look the same, prefer the one with fewer codes. Pages
 * stay simpler to edit, and the dithering step has fewer hidden dependencies (held mosaics) to respect.
 */
const CODE_EPS = 5e-5;

const mIdx = (fi: number, b: number, h: number, held: number) => (((fi * 8 + b) * 2 + h) << 6) | held;
const aIdx = (fi: number, b: number, h: number) => NM + (fi * 8 + b) * 2 + h;

/** Area weights of the six sextants (rows are 6/8/6 pixels tall). */
const SP_WEIGHT = [0.15, 0.15, 0.2, 0.2, 0.15, 0.15];

/** Approximate sextant coverage mask of every text glyph (used to estimate what a text cell looks like). */
const GLYPH_MASK = new Uint8Array(128);
for (let code = 0x20; code < 0x80; code++) {
  const counts = [0, 0, 0, 0, 0, 0];
  for (let y = 0; y < 20; y++) {
    const rowBits = GLYPH_ROWS[(code - 0x20) * 20 + y];
    const sy = y < 6 ? 0 : y < 14 ? 1 : 2;
    for (let x = 0; x < 12; x++) if (rowBits & (1 << (11 - x))) counts[sy * 2 + (x < 6 ? 0 : 1)]++;
  }
  let mask = 0;
  counts.forEach((n, sp) => {
    const area = 6 * (sp >> 1 === 1 ? 8 : 6);
    if (n / area > 0.3) mask |= 1 << sp;
  });
  GLYPH_MASK[code] = mask;
}

/**
 * Legibility cost of text in colour f on background b: the same colour is not allowed at all, and pairs
 * with little lightness difference (white on yellow, cyan on white…) are penalised heavily.
 */
const TEXT_PENALTY = new Float32Array(64);
for (let f = 0; f < 8; f++) for (let b = 0; b < 8; b++) {
  const dL = Math.abs(PALETTE_LAB[f * 3] - PALETTE_LAB[b * 3]);
  TEXT_PENALTY[f * 8 + b] = f === b ? Infinity : 3 * Math.max(0, 0.4 - dL);
}

const WR = 0.2126 * 3, WG = 0.7152 * 3, WB = 0.0722 * 3;
const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

interface CellLock {
  code: number;
  mode: 0 | 1 | 2; // 0 any, 1 alpha, 2 mosaic
  fg: number; // 0 any
}

export interface ConvertResult {
  page: Uint8Array;
  /** Total DP error, for diagnostics. */
  error: number;
}

export function convertImage(target: Target, opts: ConvertOptions): ConvertResult {
  const page = new Uint8Array(ROWS * COLS).fill(SPACE);
  if (opts.base) for (let i = 0; i < page.length; i++) page[i] = opts.base[i] & 0x7f;

  const { region } = opts;
  const r0 = Math.max(0, region.row), r1 = Math.min(ROWS, region.row + region.rows);
  const c0 = Math.max(0, region.col), c1 = Math.min(COLS, region.col + region.cols);
  const lw = opts.lightnessWeight ?? 1;
  const cw = opts.chromaWeight ?? 2;
  const noiseK = opts.ditherNoise ?? 0.15;
  // Visibility of dithering between each pair of colours: lightness difference plus (heavily weighted) colour difference.
  const pairNoise = new Float32Array(64);
  for (let f = 0; f < 8; f++) for (let b = 0; b < 8; b++) {
    const dL = PALETTE_LAB[f * 3] - PALETTE_LAB[b * 3];
    const dA = PALETTE_LAB[f * 3 + 1] - PALETTE_LAB[b * 3 + 1];
    const dB = PALETTE_LAB[f * 3 + 2] - PALETTE_LAB[b * 3 + 2];
    pairNoise[f * 8 + b] = noiseK * (dL * dL + 8 * (dA * dA + dB * dB));
  }
  const diffuse = opts.dither === 'floyd' || opts.dither === 'atkinson';
  const dithering = opts.dither !== 'none';
  const strength = Math.max(0, Math.min(1, opts.ditherStrength));

  const fgOk = new Uint8Array(8), bgOk = new Uint8Array(8);
  for (let k = 0; k < 8; k++) {
    fgOk[k] = k > 0 && (opts.colours & (1 << k)) ? 1 : 0;
    bgOk[k] = k === 0 || (opts.colours & (1 << k)) ? 1 : 0;
  }
  if (!fgOk.some((v) => v)) fgOk[7] = 1;

  // Working target with accumulated diffusion error, in the dithering tone space (linear^(1/g)).
  // The palette is pure 0/1 RGB, so its colours are identical in every such space.
  const g = opts.ditherGamma ?? 2.2;
  const work = new Float32Array(target.lin.length);
  for (let i = 0; i < work.length; i++) work[i] = Math.pow(target.lin[i], 1 / g);
  // Per-sextant weight; 0 means "don't care", >1 protects mosaic letters from being overwritten by control codes.
  const weight = target.weight ? target.weight.slice() : new Float32Array(SUB_COLS * SUB_ROWS).fill(1);

  // Locks: explicit ones plus preserved content outside the region.
  const locks: (CellLock | null)[] = new Array(ROWS * COLS).fill(null);
  if (opts.keepOutside && opts.base) {
    const tmpRow = new Array<number>(COLS);
    for (let r = r0; r < r1; r++) {
      for (let c = 0; c < COLS; c++) tmpRow[c] = opts.base[r * COLS + c] & 0x7f;
      const { cells } = decodeRow(tmpRow);
      for (let c = 0; c < COLS; c++) {
        if (c >= c0 && c < c1) continue;
        const code = tmpRow[c];
        if (code === SPACE) continue;
        const a = cells[c];
        if (code < 0x20) locks[r * COLS + c] = { code, mode: 0, fg: 0 };
        else locks[r * COLS + c] = { code, mode: a.mosaicMode ? 2 : 1, fg: a.fg };
      }
    }
  }
  for (const l of opts.locks ?? []) {
    if (l.row < 0 || l.row >= ROWS || l.col < 0 || l.col >= COLS) continue;
    locks[l.row * COLS + l.col] = { code: l.code & 0x7f, mode: l.mode === 'alpha' ? 1 : l.mode === 'mosaic' ? 2 : 0, fg: l.fg ?? 0 };
  }
  // Outside the region (in region rows) the target is plain black.
  for (let r = r0; r < r1; r++) {
    for (let c = 0; c < COLS; c++) {
      if (c >= c0 && c < c1) continue;
      for (let s = 0; s < 6; s++) {
        const k = (r * 3 + (s >> 1)) * SUB_COLS + c * 2 + (s & 1);
        work[k * 3] = 0; work[k * 3 + 1] = 0; work[k * 3 + 2] = 0;
      }
    }
  }

  // Per-row buffers.
  const exact = new Float32Array(COLS * 64 * 64); // [c][f*8+b][ch]
  const credit = new Float32Array(COLS * 64); // dither credit per pair, subtracted for mosaic cells
  const cur = new Float64Array(NS), nxt = new Float64Array(NS);
  const bpState = new Int32Array(COLS * NS);
  const bpCode = new Uint8Array(COLS * NS);
  const e = new Float32Array(6 * 8);
  const tl = new Float32Array(18);
  let totalError = 0;

  const dhRows = new Set((opts.doubleHeightRows ?? []).filter((r) => r >= r0 && r + 1 < r1));
  for (let r = r0; r < r1; r++) {
    if (dhRows.has(r - 1)) {
      // hidden by the double-height row above
      for (let c = 0; c < COLS; c++) page[r * COLS + c] = SPACE;
      continue;
    }
    const dh = dhRows.has(r);
    if (dh) {
      stretchTargetForDoubleHeight(work, r);
      locks[r * COLS] = { code: 0x0d, mode: 0, fg: 0 };
    }
    // ---- cell costs ------------------------------------------------------------------------------------
    let rowNeedsAlpha = false;
    for (let c = 0; c < COLS; c++) {
      const lk = locks[r * COLS + c];
      if (lk && lk.mode === 1) rowNeedsAlpha = true;
      for (let sp = 0; sp < 6; sp++) {
        const k = (r * 3 + (sp >> 1)) * SUB_COLS + c * 2 + (sp & 1);
        const w = SP_WEIGHT[sp] * weight[k];
        linearToOklab(
          Math.pow(clamp(work[k * 3], 0, 1), g), Math.pow(clamp(work[k * 3 + 1], 0, 1), g), Math.pow(clamp(work[k * 3 + 2], 0, 1), g),
          tl, sp * 3,
        );
        const L = tl[sp * 3], A = tl[sp * 3 + 1], B = tl[sp * 3 + 2];
        const forb = target.forbid ? target.forbid[k] : 0;
        for (let p = 0; p < 8; p++) {
          const dL = L - PALETTE_LAB[p * 3], dA = A - PALETTE_LAB[p * 3 + 1], dB = B - PALETTE_LAB[p * 3 + 2];
          let cost = w * (lw * dL * dL + cw * (dA * dA + dB * dB));
          if (forb & (1 << p)) cost += SP_WEIGHT[sp] * 12;
          e[sp * 8 + p] = cost;
        }
      }
      for (let f = 0; f < 8; f++) {
        for (let b = 0; b < 8; b++) {
          const base = (c * 64 + f * 8 + b) * 64;
          let sum = 0;
          for (let sp = 0; sp < 6; sp++) sum += e[sp * 8 + b];
          exact[base] = sum;
          let best = sum;
          for (let ch = 1; ch < 64; ch++) {
            const low = 31 - Math.clz32(ch & -ch);
            const v = exact[base + (ch & (ch - 1))] + e[low * 8 + f] - e[low * 8 + b];
            exact[base + ch] = v;
            if (v < best) best = v;
          }
          let cr = 0;
          if (dithering && f !== b && strength > 0) {
            // How well could the pair reproduce the target if its sextants were dithered?
            let seg = 0;
            const fL = PALETTE_LAB[f * 3], fA = PALETTE_LAB[f * 3 + 1], fB = PALETTE_LAB[f * 3 + 2];
            const bL = PALETTE_LAB[b * 3], bA = PALETTE_LAB[b * 3 + 1], bB = PALETTE_LAB[b * 3 + 2];
            const dL = fL - bL, dA = fA - bA, dB = fB - bB;
            const len2 = lw * dL * dL + cw * (dA * dA + dB * dB);
            const noise = pairNoise[f * 8 + b];
            for (let sp = 0; sp < 6; sp++) {
              const k = (r * 3 + (sp >> 1)) * SUB_COLS + c * 2 + (sp & 1);
              const tL = tl[sp * 3] - bL, tA = tl[sp * 3 + 1] - bA, tB = tl[sp * 3 + 2] - bB;
              let u = (lw * tL * dL + cw * (tA * dA + tB * dB)) / len2;
              u = u < 0 ? 0 : u > 1 ? 1 : u;
              const xL = tL - u * dL, xA = tA - u * dA, xB = tB - u * dB;
              seg += SP_WEIGHT[sp] * weight[k] * (lw * xL * xL + cw * (xA * xA + xB * xB) + noise * u * (1 - u));
            }
            cr = Math.max(0, (best - seg) * strength);
          }
          credit[c * 64 + f * 8 + b] = cr;
        }
      }
    }

    // ---- dynamic program ---------------------------------------------------------------------------------
    cur.fill(INF);
    cur[aIdx(6, 0, 0)] = 0; // start of row: alpha white on black, hold off
    for (let c = 0; c < COLS; c++) {
      nxt.fill(INF);
      const bpBase = c * NS;
      const exBase = c * 64 * 64;
      const lk = locks[r * COLS + c];

      if (lk) {
        // Forced transition from every reachable state.
        for (let s = 0; s < NS; s++) {
          const v0 = cur[s];
          if (v0 >= INF) continue;
          const res = applyCode(s, lk, exact, exBase);
          if (res) { const t_ = res[0], v_ = v0 + res[1]; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = lk.code; } }
        }
      } else {
        // 1. mosaic characters
        for (let fi = 0; fi < 7; fi++) {
          const f = fi + 1;
          for (let b = 0; b < 8; b++) {
            const pair = exBase + (f * 8 + b) * 64;
            const cr = credit[c * 64 + f * 8 + b];
            for (let h = 0; h < 2; h++) {
              const base = mIdx(fi, b, h, 0);
              let m = INF, arg = -1;
              for (let held = 0; held < 64; held++) {
                const v = cur[base + held];
                if (v < m) { m = v; arg = base + held; }
              }
              if (arg < 0) continue;
              for (let ch = 0; ch < 64; ch++) { const t_ = base + ch, v_ = m + exact[pair + ch] - cr; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = arg; bpCode[bpBase + t_] = sextantToCode(ch); } }
            }
          }
        }
        // 2. spacing attributes in mosaic mode
        const allowHold = opts.allowHold;
        for (let b = 0; b < 8; b++) {
          for (let h = 0; h < 2; h++) {
            for (let held = 0; held < 64; held++) {
              const hd = h ? held : 0;
              // Best and second-best "leave this cell with fg f" costs, for the colour-change transitions:
              // a change to colour f2 comes from the best state whose colour isn't f2 already.
              let b1 = INF, b1f = -1, b1s = -1, b2 = INF, b2s = -1;
              for (let fi = 0; fi < 7; fi++) {
                const f = fi + 1;
                const s = mIdx(fi, b, h, held);
                if (cur[s] >= INF) continue;
                const v0 = cur[s] + CODE_EPS;
                const disp = exact[exBase + (f * 8 + b) * 64 + hd];
                const v = v0 + disp;
                if (v < b1) { b2 = b1; b2s = b1s; b1 = v; b1f = f; b1s = s; } else if (v < b2) { b2 = v; b2s = s; }
                if (rowNeedsAlpha) {
                  for (let f2 = 1; f2 < 8; f2++) { const t_ = aIdx(f2 - 1, b, h); if (v < nxt[t_]) { nxt[t_] = v; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = f2; } }
                }
                // new background (set-at): the cell becomes solid foreground colour
                if (b !== f && bgOk[f]) { const t_ = mIdx(fi, f, h, held), v_ = v0 + exact[exBase + (f * 8 + f) * 64]; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x1d; } }
                // black background (set-at)
                if (b !== 0) { const t_ = mIdx(fi, 0, h, held), v_ = v0 + exact[exBase + f * 8 * 64 + hd]; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x1c; } }
                // hold (set-at: this cell already shows the held mosaic) / release (set-after)
                if (allowHold && h === 0) { const t_ = mIdx(fi, b, 1, held), v_ = v0 + exact[exBase + (f * 8 + b) * 64 + held]; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x1e; } }
                if (h === 1) { const t_ = mIdx(fi, b, 0, held); if (v < nxt[t_]) { nxt[t_] = v; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x1f; } }
              }
              if (b1s < 0) continue;
              // foreground colour change (set-after: this cell still shows the old colour)
              for (let f2 = 1; f2 < 8; f2++) {
                if (!fgOk[f2]) continue;
                const useFirst = b1f !== f2;
                const v = useFirst ? b1 : b2;
                if (v >= INF) continue;
                const t_ = mIdx(f2 - 1, b, h, held);
                if (v < nxt[t_]) { nxt[t_] = v; bpState[bpBase + t_] = useFirst ? b1s : b2s; bpCode[bpBase + t_] = 0x10 + f2; }
              }
            }
          }
        }
        // 3. alpha mode (start of row, or around locked text)
        for (let fi = 0; fi < 7; fi++) {
          const f = fi + 1;
          for (let b = 0; b < 8; b++) {
            for (let h = 0; h < 2; h++) {
              const s = aIdx(fi, b, h);
              const vs = cur[s];
              if (vs >= INF) continue;
              const v0 = vs + CODE_EPS;
              const solidB = exact[exBase + (b * 8 + b) * 64];
              { const t_ = s, v_ = vs + solidB; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = SPACE; } }
              for (let f2 = 1; f2 < 8; f2++) {
                if (!fgOk[f2]) continue;
                { const t_ = mIdx(f2 - 1, b, h, 0), v_ = v0 + solidB; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x10 + f2; } }
              }
              if (rowNeedsAlpha) for (let f2 = 1; f2 < 8; f2++) if (f2 !== f) { const t_ = aIdx(f2 - 1, b, h), v_ = v0 + solidB; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = f2; } }
              if (b !== f && bgOk[f]) { const t_ = aIdx(fi, f, h), v_ = v0 + exact[exBase + (f * 8 + f) * 64]; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x1d; } }
              if (b !== 0) { const t_ = aIdx(fi, 0, h), v_ = v0 + exact[exBase]; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = 0x1c; } }
              if (opts.allowHold) { const t_ = aIdx(fi, b, 1 - h), v_ = v0 + solidB; if (v_ < nxt[t_]) { nxt[t_] = v_; bpState[bpBase + t_] = s; bpCode[bpBase + t_] = h ? 0x1f : 0x1e; } }
            }
          }
        }
      }
      cur.set(nxt);
    }

    // ---- backtrack ---------------------------------------------------------------------------------------
    let bestS = 0, bestV = INF;
    for (let s = 0; s < NS; s++) if (cur[s] < bestV) { bestV = cur[s]; bestS = s; }
    if (bestV >= INF) {
      // No feasible path (contradictory locks): leave the row as it was.
      continue;
    }
    totalError += bestV;
    const rowCodes = new Uint8Array(COLS);
    let s = bestS;
    for (let c = COLS - 1; c >= 0; c--) {
      rowCodes[c] = bpCode[c * NS + s];
      s = bpState[c * NS + s];
    }

    // ---- dithering within the chosen attributes -----------------------------------------------------------
    if (dithering) ditherRow(r, rowCodes, locks, work, weight, opts.dither, strength, diffuse, opts.chromaDiffusion ?? 0.5);
    for (let c = 0; c < COLS; c++) page[r * COLS + c] = rowCodes[c];
  }

  return { page, error: totalError };
}

/**
 * Replace the three sextant rows of row r with what double-height sextants see: each covers 12/16/12 of the
 * 40 pixel lines of rows r and r+1. Works on the work buffer, so diffused error from above is included.
 */
function stretchTargetForDoubleHeight(work: Float32Array, r: number): void {
  // pixel lines per source sextant row: [6, 8, 6, 6, 8, 6] over rows r and r+1
  // DH sextant 0 = lines 0-11, 1 = lines 12-27, 2 = lines 28-39
  const parts: [number, number][][] = [
    [[0, 6], [1, 6]],
    [[1, 2], [2, 6], [3, 6], [4, 2]],
    [[4, 6], [5, 6]],
  ];
  const out = new Float32Array(3 * SUB_COLS * 3);
  for (let s = 0; s < 3; s++) {
    for (let X = 0; X < SUB_COLS; X++) {
      let a = 0, b = 0, c = 0, n = 0;
      for (const [srcRow, lines] of parts[s]) {
        const k = ((r * 3 + srcRow) * SUB_COLS + X) * 3;
        a += work[k] * lines; b += work[k + 1] * lines; c += work[k + 2] * lines; n += lines;
      }
      const o = (s * SUB_COLS + X) * 3;
      out[o] = a / n; out[o + 1] = b / n; out[o + 2] = c / n;
    }
  }
  work.set(out, r * 3 * SUB_COLS * 3);
}

/** General (slow path) transition for a locked cell. Returns [nextState, displayCost] or null if not allowed. */
function applyCode(s: number, lk: CellLock, exact: Float32Array, exBase: number): [number, number] | null {
  let mosaic: boolean, fi: number, b: number, h: number, held: number;
  if (s >= NM) {
    const t = s - NM;
    mosaic = false; h = t & 1; b = (t >> 1) & 7; fi = t >> 4; held = 0;
  } else {
    mosaic = true; held = s & 63; h = (s >> 6) & 1; b = (s >> 7) & 7; fi = s >> 10;
  }
  const f = fi + 1;
  const code = lk.code;
  if (code >= 0x20) {
    if (lk.mode === 1 && mosaic) return null;
    if (lk.mode === 2 && !mosaic) return null;
    if (lk.fg && lk.fg !== f) return null;
    if (mosaic && isMosaicGraphic(code)) {
      const ch = codeToSextant(code);
      return [mIdx(fi, b, h, ch), exact[exBase + (f * 8 + b) * 64 + ch]];
    }
    const mask = GLYPH_MASK[code];
    // Text (and graphics-mode letters) must stay readable. Spaces have no ink, so any background will do.
    const penalty = code === SPACE ? 0 : TEXT_PENALTY[f * 8 + b];
    if (penalty === Infinity) return null;
    return [s, exact[exBase + (f * 8 + b) * 64 + mask] + penalty];
  }
  // spacing attributes
  let nf = f, nb = b, nh = h, nMosaic = mosaic, nHeld = held;
  let db = b, dh = h; // display background / hold (set-at effects)
  switch (code) {
    case 1: case 2: case 3: case 4: case 5: case 6: case 7:
      nf = code; nMosaic = false; nHeld = 0; break;
    case 0x11: case 0x12: case 0x13: case 0x14: case 0x15: case 0x16: case 0x17:
      nf = code & 7; nMosaic = true; break;
    case 0x1c: nb = 0; db = 0; break;
    case 0x1d: nb = f; db = f; break;
    case 0x1e: nh = 1; dh = 1; break;
    case 0x1f: nh = 0; break;
    case 0x0c: case 0x0d: nHeld = 0; break; // size change clears the held mosaic (approximation)
    default: break;
  }
  const show = mosaic && dh ? held : 0;
  const cost = exact[exBase + (f * 8 + db) * 64 + show];
  const next = nMosaic ? mIdx(nf - 1, nb, nh, nHeld) : aIdx(nf - 1, nb, nh);
  return [next, cost];
}

/**
 * Re-choose the sextants of every mosaic cell in a row (keeping the DP's colour attributes) using
 * error diffusion or ordered dithering, and push the remaining error into the rows below.
 */
function ditherRow(
  r: number,
  codes: Uint8Array,
  locks: (CellLock | null)[],
  work: Float32Array,
  weight: Float32Array,
  mode: DitherMode,
  strength: number,
  diffuse: boolean,
  chromaDiffusion: number,
): void {
  // Simulate the row to learn each cell's role.
  // 0 solid, 1 mosaic (dither), 2 held display, 3 text/locked (no error), 4 mosaic kept as the search chose it
  const kind = new Uint8Array(COLS);
  const fgA = new Uint8Array(COLS), bgA = new Uint8Array(COLS);
  const heldSrc = new Int8Array(COLS).fill(-1);
  const bits = new Uint8Array(COLS);
  {
    let fg = 7, nextFg = 7, bg = 0, mosaics = false, nextMosaics = false, hold = false, nextHold = false;
    let held = -1;
    for (let c = 0; c < COLS; c++) {
      fg = nextFg; mosaics = nextMosaics; hold = nextHold;
      const code = codes[c];
      const locked = locks[r * COLS + c] !== null;
      if (code < 0x20) {
        if (code >= 1 && code <= 7) { nextFg = code; nextMosaics = false; }
        else if (code >= 0x11 && code <= 0x17) { nextFg = code & 7; nextMosaics = true; }
        else if (code === 0x1c) bg = 0;
        else if (code === 0x1d) bg = fg;
        else if (code === 0x1e) { nextHold = true; hold = true; }
        else if (code === 0x1f) nextHold = false;
        else if (code === 0x0c || code === 0x0d) held = -1;
        fgA[c] = fg; bgA[c] = bg;
        if (hold && mosaics && held >= 0) {
          kind[c] = 2;
          heldSrc[c] = held;
          // The search picked the held mosaic for how it looks in both places: dithering it would change
          // what this cell shows (e.g. white-on-white blocks turning into a black held space).
          if (kind[held] === 1) kind[held] = 4;
        } else kind[c] = 0;
        if (code >= 1 && code <= 7) held = -1;
      } else {
        fgA[c] = fg; bgA[c] = bg;
        if (mosaics && isMosaicGraphic(code)) {
          kind[c] = locked ? 3 : 1;
          bits[c] = codeToSextant(code);
          held = c;
        } else {
          kind[c] = 3;
        }
      }
    }
  }

  for (let sy = 0; sy < 3; sy++) {
    const Y = r * 3 + sy;
    for (let X = 0; X < SUB_COLS; X++) {
      const c = X >> 1;
      const sp = sy * 2 + (X & 1);
      const k = Y * SUB_COLS + X;
      const L = work[k * 3], A = work[k * 3 + 1], B = work[k * 3 + 2];
      let col: number;
      switch (kind[c]) {
        case 1: {
          const f = fgA[c], b = bgA[c];
          let on = (bits[c] & (1 << sp)) !== 0; // same colours: keep the searched pattern
          if (f !== b) {
            // Position of the target along the line between the two colours, in luma-weighted linear RGB.
            const dR = PALETTE_LIN[f * 3] - PALETTE_LIN[b * 3];
            const dG = PALETTE_LIN[f * 3 + 1] - PALETTE_LIN[b * 3 + 1];
            const dB = PALETTE_LIN[f * 3 + 2] - PALETTE_LIN[b * 3 + 2];
            const u = (WR * (L - PALETTE_LIN[b * 3]) * dR + WG * (A - PALETTE_LIN[b * 3 + 1]) * dG + WB * (B - PALETTE_LIN[b * 3 + 2]) * dB) /
              (WR * dR * dR + WG * dG * dG + WB * dB * dB);
            const thr = mode === 'ordered' ? 0.5 + (BAYER4[(Y & 3) * 4 + (X & 3)] - 0.5) * strength : 0.5;
            on = u > thr;
          }
          if (on) bits[c] |= 1 << sp; else bits[c] &= ~(1 << sp);
          col = on ? f : b;
          break;
        }
        case 4:
          col = bits[c] & (1 << sp) ? fgA[c] : bgA[c];
          break;
        case 2: {
          const src = heldSrc[c];
          col = bits[src] & (1 << sp) ? fgA[c] : bgA[c];
          break;
        }
        case 0:
          col = bgA[c];
          break;
        default:
          col = -1;
      }
      // Only dithered mosaic cells pass their error on: fixed cells (attributes, text) would cause streaks.
      if (!diffuse || kind[c] !== 1 || weight[k] === 0) continue;
      // Error in linear light; the chroma part (error minus its luminance) is damped.
      let eR = (L - PALETTE_LIN[col * 3]) * strength;
      let eG = (A - PALETTE_LIN[col * 3 + 1]) * strength;
      let eB = (B - PALETTE_LIN[col * 3 + 2]) * strength;
      const eY = 0.2126 * eR + 0.7152 * eG + 0.0722 * eB;
      eR = eY + (eR - eY) * chromaDiffusion;
      eG = eY + (eG - eY) * chromaDiffusion;
      eB = eY + (eB - eY) * chromaDiffusion;
      const push = (dx: number, dy: number, w: number) => {
        const x = X + dx, y = Y + dy;
        if (x < 0 || x >= SUB_COLS || y >= SUB_ROWS) return;
        const kk = (y * SUB_COLS + x) * 3;
        // keep the accumulated target inside a sane range so errors can't snowball
        work[kk] = clamp(work[kk] + eR * w, -0.5, 1.5);
        work[kk + 1] = clamp(work[kk + 1] + eG * w, -0.5, 1.5);
        work[kk + 2] = clamp(work[kk + 2] + eB * w, -0.5, 1.5);
      };
      if (mode === 'atkinson') {
        const w = 1 / 8;
        push(1, 0, w); push(2, 0, w); push(-1, 1, w); push(0, 1, w); push(1, 1, w); push(0, 2, w);
      } else {
        push(1, 0, 7 / 16); push(-1, 1, 3 / 16); push(0, 1, 5 / 16); push(1, 1, 1 / 16);
      }
    }
  }

  for (let c = 0; c < COLS; c++) if (kind[c] === 1) codes[c] = sextantToCode(bits[c]);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
