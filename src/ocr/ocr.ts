import { linearToOklab, PALETTE_LAB, SRGB8_TO_LINEAR, srgbToLinear } from '../convert/colour';

export interface BBox { x0: number; y0: number; x1: number; y1: number }

/** A line of text found in the source image (coordinates in source image pixels). */
export interface TextLine {
  id: number;
  text: string;
  bbox: BBox;
  confidence: number;
  /** Each recognised character (no spaces) with its box, to redraw lettering in place. */
  letters: { ch: string; bbox: BBox }[];
  /** Teletext colour for the lettering: 1..7 as text, 0..7 (black too) as mosaic letters. */
  colour: number;
  /** The nearest colour teletext text can have (not black), used when the line becomes text. */
  textColour: number;
  /** Average ink colour of the lettering (sRGB 0-255), used to mask out original lettering cleanly. */
  inkRgb?: [number, number, number];
  /** Average colour behind the text (sRGB 0-255), used to paint the original lettering out of the image. */
  background: [number, number, number];
  /** Teletext text in normal or double height, or redrawn as mosaic letters. */
  size: TextSize;
  enabled: boolean;
}

export type TextSize = 'normal' | 'double' | 'mosaic';

export interface OcrProgress { status: string; progress: number }

type TesseractWorker = Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>>;
let workerPromise: Promise<TesseractWorker> | null = null;
let progressCb: ((p: OcrProgress) => void) | null = null;

function getWorker(): Promise<TesseractWorker> {
  if (!workerPromise) {
    workerPromise = import('tesseract.js').then(async ({ createWorker }) => {
      const w = await createWorker('eng', 1, {
        logger: (m: { status: string; progress: number }) => progressCb?.({ status: m.status, progress: m.progress }),
      });
      // "Sparse text": find as much text as possible, in any layout – posters and logos aren't documents.
      await w.setParameters({ tessedit_pageseg_mode: '11' as never });
      return w;
    });
    workerPromise.catch(() => (workerPromise = null));
  }
  return workerPromise;
}

let nextId = 1;

interface RawWord {
  text: string;
  confidence: number;
  bbox: BBox;
  symbols?: { text: string; bbox: BBox }[];
}

interface CandidateLine {
  text: string;
  bbox: BBox;
  confidence: number;
  letters: { ch: string; bbox: BBox }[];
}

function collectCandidateLines(
  blocks: { paragraphs: { lines: { words: RawWord[] }[] }[] }[] | null | undefined,
  mapBox: (bb: BBox) => BBox,
): CandidateLine[] {
  const out: CandidateLine[] = [];
  for (const block of blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        const words = line.words.filter((w) => w.confidence >= 58 && /[A-Za-z0-9]/.test(w.text) && (w.text.length > 1 || w.confidence >= 85));
        if (!words.length) continue;
        const text = words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
        const b = {
          x0: Math.min(...words.map((w) => w.bbox.x0)), x1: Math.max(...words.map((w) => w.bbox.x1)),
          y0: Math.min(...words.map((w) => w.bbox.y0)), y1: Math.max(...words.map((w) => w.bbox.y1)),
        };
        const letters = words.flatMap((w) => (w.symbols ?? []).filter((sym) => sym.text.trim()).map((sym) => ({ ch: sym.text, bbox: mapBox(sym.bbox) })));
        out.push({
          text,
          bbox: mapBox(b),
          confidence: words.reduce((sum, w) => sum + w.confidence, 0) / words.length,
          letters,
        });
      }
    }
  }
  return out;
}

/**
 * Find lines of text in `source` (optionally only inside `crop`, in source pixels).
 * Runs entirely in the browser; the first call downloads the recognition engine and English data.
 */
export async function findText(source: CanvasImageSource & { width: number; height: number }, crop: BBox | null, onProgress: (p: OcrProgress) => void): Promise<TextLine[]> {
  progressCb = onProgress;
  const c = crop ?? { x0: 0, y0: 0, x1: source.width, y1: source.height };
  const cw = Math.max(1, Math.round(c.x1 - c.x0)), chh = Math.max(1, Math.round(c.y1 - c.y0));
  // Upscale smaller images so small subtitles reach ~20-30px tall, while capping large images for speed.
  const scale = Math.min(2, Math.max(1, 1500 / Math.max(cw, chh)), 2500 / Math.max(cw, chh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(cw * scale);
  canvas.height = Math.round(chh * scale);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, c.x0, c.y0, cw, chh, 0, 0, canvas.width, canvas.height);

  const worker = await getWorker();
  onProgress({ status: 'recognizing text', progress: 0 });
  await worker.setParameters({ tessedit_pageseg_mode: '11' as never });
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);

  const candidates = collectCandidateLines(data.blocks, (bb) => bb);

  // Second pass for dark-background graphics with bright lettering (and/or drop shadows or decorative frames):
  // isolate bright foreground ink as crisp dark-on-white, strip frames/ribbons, and read each text band at
  // Tesseract's preferred character height.
  const bright = extractBrightInkBands(pixels.data, canvas.width, canvas.height);
  if (bright && bright.bands.length) {
    await worker.setParameters({ tessedit_pageseg_mode: '7' as never });
    const bandCanvas = document.createElement('canvas');
    const bctx = bandCanvas.getContext('2d')!;
    const scaledCanvas = document.createElement('canvas');
    const sctx = scaledCanvas.getContext('2d')!;
    const margin = 16;

    for (const band of bright.bands) {
      const pad = Math.max(8, Math.round(band.medH * 0.35));
      const bx0 = Math.max(0, band.x0 - pad), by0 = Math.max(0, band.y0 - pad);
      const bx1 = Math.min(canvas.width, band.x1 + pad + 1), by1 = Math.min(canvas.height, band.y1 + pad + 1);
      const bw = bx1 - bx0, bh = by1 - by0;
      if (bw < 6 || bh < 6) continue;

      // Upscale tiny lines toward ~55px height; never downscale large display lines (keeps hairlines crisp).
      const lineScale = Math.min(3, Math.max(1, 55 / Math.max(10, band.medH)));
      bandCanvas.width = bw;
      bandCanvas.height = bh;
      const imgData = bctx.createImageData(bw, bh);
      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          const v = bright.cleaned[(by0 + y) * canvas.width + (bx0 + x)];
          const o = (y * bw + x) * 4;
          imgData.data[o] = v; imgData.data[o + 1] = v; imgData.data[o + 2] = v; imgData.data[o + 3] = 255;
        }
      }
      bctx.putImageData(imgData, 0, 0);

      const sw = Math.max(1, Math.round(bw * lineScale)), sh = Math.max(1, Math.round(bh * lineScale));
      scaledCanvas.width = sw + margin * 2;
      scaledCanvas.height = sh + margin * 2;
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(0, 0, scaledCanvas.width, scaledCanvas.height);
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = 'high';
      sctx.drawImage(bandCanvas, 0, 0, bw, bh, margin, margin, sw, sh);

      const { data: bd } = await worker.recognize(scaledCanvas, {}, { blocks: true });
      const mapBack = (bb: BBox): BBox => ({
        x0: bx0 + Math.max(0, bb.x0 - margin) / lineScale,
        y0: by0 + Math.max(0, bb.y0 - margin) / lineScale,
        x1: bx0 + Math.min(sw, bb.x1 - margin) / lineScale,
        y1: by0 + Math.min(sh, bb.y1 - margin) / lineScale,
      });
      candidates.push(...collectCandidateLines(bd.blocks, mapBack));
    }
    await worker.setParameters({ tessedit_pageseg_mode: '11' as never });
  }

  const merged = mergeCandidates(candidates);
  const toSource = (bb: BBox): BBox => ({
    x0: c.x0 + bb.x0 / scale, y0: c.y0 + bb.y0 / scale,
    x1: c.x0 + bb.x1 / scale, y1: c.y0 + bb.y1 / scale,
  });

  return merged.map((m) => {
    const colours = textColours(pixels, m.bbox);
    return {
      id: nextId++,
      text: m.text,
      bbox: toSource(m.bbox),
      confidence: m.confidence,
      letters: m.letters.map((l) => ({ ch: l.ch, bbox: toSource(l.bbox) })),
      colour: colours.ink,
      textColour: colours.text,
      inkRgb: colours.inkRgb,
      background: colours.background,
      size: 'normal',
      enabled: true,
    };
  });
}

/** Deduplicate overlapping lines from multiple OCR passes, keeping the cleaner / higher-confidence reading. */
function mergeCandidates(candidates: CandidateLine[]): CandidateLine[] {
  const score = (l: CandidateLine) => {
    const nonSpace = l.text.replace(/\s+/g, '');
    const alnum = nonSpace.replace(/[^A-Za-z0-9]/g, '').length;
    const purity = nonSpace.length ? alnum / nonSpace.length : 0;
    return l.confidence * (0.5 + 0.5 * purity);
  };
  const sorted = [...candidates].sort((a, b) => score(b) - score(a));
  const kept: CandidateLine[] = [];
  for (const cand of sorted) {
    const overlaps = kept.some((k) => {
      const ix = Math.min(k.bbox.x1, cand.bbox.x1) - Math.max(k.bbox.x0, cand.bbox.x0);
      const iy = Math.min(k.bbox.y1, cand.bbox.y1) - Math.max(k.bbox.y0, cand.bbox.y0);
      if (ix <= 0 || iy <= 0) return false;
      const minH = Math.min(k.bbox.y1 - k.bbox.y0, cand.bbox.y1 - cand.bbox.y0);
      const minW = Math.min(k.bbox.x1 - k.bbox.x0, cand.bbox.x1 - cand.bbox.x0);
      return iy > minH * 0.4 && ix > minW * 0.3;
    });
    if (!overlaps) kept.push(cand);
  }
  return kept.sort((a, b) => a.bbox.y0 - b.bbox.y0);
}

export interface TextBand { x0: number; y0: number; x1: number; y1: number; medH: number }

/**
 * For dark-background images with bright foreground lettering (and possibly coloured drop shadows or
 * decorative brackets/ribbons), extract a clean dark-on-white mask of the bright ink and group character-
 * shaped connected components into horizontal text bands. Returns null for light-background images.
 */
export function extractBrightInkBands(
  rgba: Uint8ClampedArray | Uint8Array,
  w: number,
  h: number,
): { cleaned: Uint8Array; bands: TextBand[] } | null {
  const n = w * h;
  const luma = new Uint8Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const L = Math.round(0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2]);
    luma[i] = L;
    hist[L]++;
  }
  let acc = 0, p50 = 0, p99 = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (!p50 && acc >= n * 0.5) p50 = v;
    if (acc >= n * 0.99) { p99 = v; break; }
  }
  if (p99 - p50 < 50 || p50 >= 140) return null;

  const lo = Math.round(p50 + (p99 - p50) * 0.65);
  const hi = Math.min(255, Math.max(lo + 16, Math.round(p99 * 0.96)));
  const gray = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = Math.max(0, Math.min(1, (luma[i] - lo) / (hi - lo)));
    gray[i] = Math.round((1 - t) * 255);
  }

  interface Comp { x0: number; y0: number; x1: number; y1: number; bw: number; bh: number }
  const cleaned = gray.slice();
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const comps: Comp[] = [];

  for (let i = 0; i < n; i++) {
    if (seen[i] || gray[i] >= 200) continue;
    let sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    const pts: number[] = [];
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    while (sp > 0) {
      const idx = stack[--sp];
      pts.push(idx);
      const x = idx % w, y = (idx - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && !seen[idx - 1] && gray[idx - 1] < 200) { seen[idx - 1] = 1; stack[sp++] = idx - 1; }
      if (x + 1 < w && !seen[idx + 1] && gray[idx + 1] < 200) { seen[idx + 1] = 1; stack[sp++] = idx + 1; }
      if (y > 0 && !seen[idx - w] && gray[idx - w] < 200) { seen[idx - w] = 1; stack[sp++] = idx - w; }
      if (y + 1 < h && !seen[idx + w] && gray[idx + w] < 200) { seen[idx + w] = 1; stack[sp++] = idx + w; }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const fill = pts.length / (bw * bh);
    let isFrame = false;
    if (bw > bh * 1.5 && bw > 16 && fill < 0.45) {
      let interior = 0;
      const ix0 = x0 + Math.ceil(bw * 0.2), ix1 = x1 - Math.ceil(bw * 0.2);
      const iy0 = y0 + Math.ceil(bh * 0.25), iy1 = y1 - Math.ceil(bh * 0.25);
      for (const p of pts) {
        const px = p % w, py = (p - px) / w;
        if (px >= ix0 && px <= ix1 && py >= iy0 && py <= iy1) interior++;
      }
      if (interior / pts.length < 0.15) isFrame = true;
    }
    const isGraphic = (bw > bh * 3.5 && bw > 20) || (bh > bw * 6 && bh > 20) || bw > w * 0.25 || bh > h * 0.35 || isFrame || (bw < 3 && bh < 3);
    if (isGraphic) {
      for (const p of pts) cleaned[p] = 255;
    } else if (bh >= 6) {
      comps.push({ x0, y0, x1, y1, bw, bh });
    }
  }

  // Group character-like components into horizontal text bands.
  comps.sort((a, b) => a.y0 - b.y0);
  const groups: Comp[][] = [];
  for (const c of comps) {
    let target: Comp[] | null = null;
    for (const g of groups) {
      const gy0 = Math.min(...g.map((x) => x.y0)), gy1 = Math.max(...g.map((x) => x.y1));
      const ov = Math.min(gy1, c.y1) - Math.max(gy0, c.y0);
      const minH = Math.min(gy1 - gy0 + 1, c.bh);
      const maxH = Math.max(gy1 - gy0 + 1, c.bh);
      const isDot = c.bh < (gy1 - gy0 + 1) * 0.35 && c.bw < (gy1 - gy0 + 1) * 0.35
        && Math.abs(c.y1 - gy0) < (gy1 - gy0 + 1) * 0.5
        && g.some((x) => c.x0 >= x.x0 - 4 && c.x1 <= x.x1 + 4);
      if ((ov > minH * 0.35 && maxH < minH * 2.4) || isDot) {
        target = g;
        break;
      }
    }
    if (target) target.push(c);
    else groups.push([c]);
  }

  // Attach floating dots (e.g. i/j dots sorted above their stems) to the line directly below.
  const mergedGroups: Comp[][] = [];
  for (const g of groups) {
    const gx0 = Math.min(...g.map((x) => x.x0)), gx1 = Math.max(...g.map((x) => x.x1));
    const gy0 = Math.min(...g.map((x) => x.y0)), gy1 = Math.max(...g.map((x) => x.y1));
    if (g.length <= 2 && gy1 - gy0 + 1 < 20) {
      const below = groups.find((other) => {
        if (other === g || other.length < 3) return false;
        const oy0 = Math.min(...other.map((x) => x.y0)), oy1 = Math.max(...other.map((x) => x.y1));
        const ox0 = Math.min(...other.map((x) => x.x0)), ox1 = Math.max(...other.map((x) => x.x1));
        return gy1 <= oy0 + 5 && oy0 - gy1 < (oy1 - oy0) * 0.45 && gx0 >= ox0 - 5 && gx1 <= ox1 + 5;
      });
      if (below) { below.push(...g); continue; }
    }
    mergedGroups.push(g);
  }

  const bands: TextBand[] = mergedGroups
    .filter((g) => g.length >= 3)
    .map((g) => {
      const hs = g.map((x) => x.bh).sort((a, b) => a - b);
      return {
        x0: Math.min(...g.map((x) => x.x0)),
        y0: Math.min(...g.map((x) => x.y0)),
        x1: Math.max(...g.map((x) => x.x1)),
        y1: Math.max(...g.map((x) => x.y1)),
        medH: hs[hs.length >> 1],
      };
    });

  return { cleaned, bands };
}

/**
 * Estimate the ink and background colours of a text line: split its pixels into two colour groups;
 * the smaller group is the lettering.
 */
export function textColours(
  img: { data: Uint8ClampedArray | Uint8Array; width: number; height: number },
  b: BBox,
): { ink: number; text: number; inkRgb: [number, number, number]; background: [number, number, number] } {
  const pts: number[] = [];
  const rgb: number[] = [];
  const lab = [0, 0, 0];
  const step = Math.max(1, Math.floor(Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / 4000)));
  for (let y = Math.max(0, Math.floor(b.y0)); y < Math.min(img.height, b.y1); y += step) {
    for (let x = Math.max(0, Math.floor(b.x0)); x < Math.min(img.width, b.x1); x += step) {
      const i = (y * img.width + x) * 4;
      linearToOklab(SRGB8_TO_LINEAR[img.data[i]], SRGB8_TO_LINEAR[img.data[i + 1]], SRGB8_TO_LINEAR[img.data[i + 2]], lab);
      pts.push(lab[0], lab[1], lab[2]);
      rgb.push(img.data[i], img.data[i + 1], img.data[i + 2]);
    }
  }
  const n = pts.length / 3;
  if (n < 4) return { ink: 7, text: 7, inkRgb: [255, 255, 255], background: [0, 0, 0] };
  // 2-means, seeded with the darkest and lightest pixels
  let lo = 0, hi = 0;
  for (let i = 1; i < n; i++) { if (pts[i * 3] < pts[lo * 3]) lo = i; if (pts[i * 3] > pts[hi * 3]) hi = i; }
  const cA = [pts[lo * 3], pts[lo * 3 + 1], pts[lo * 3 + 2]];
  const cB = [pts[hi * 3], pts[hi * 3 + 1], pts[hi * 3 + 2]];
  const member = new Uint8Array(n);
  let countA = 0, countB = 0;
  for (let iter = 0; iter < 8; iter++) {
    const sA = [0, 0, 0], sB = [0, 0, 0];
    countA = 0; countB = 0;
    for (let i = 0; i < n; i++) {
      const inA = d2(pts, i, cA) <= d2(pts, i, cB);
      member[i] = inA ? 0 : 1;
      const s = inA ? sA : sB;
      s[0] += pts[i * 3]; s[1] += pts[i * 3 + 1]; s[2] += pts[i * 3 + 2];
      if (inA) countA++; else countB++;
    }
    if (countA) for (let k = 0; k < 3; k++) cA[k] = sA[k] / countA;
    if (countB) for (let k = 0; k < 3; k++) cB[k] = sB[k] / countB;
  }
  // Decide which cluster is background by sampling a thin ring just outside the text box (dense uppercase
  // lettering can fill >50% of its tight box, so pixel count alone can mistake background for ink).
  const borderSum = [0, 0, 0];
  let borderN = 0;
  const pad = Math.max(2, Math.round((b.y1 - b.y0) * 0.2));
  const ox0 = Math.max(0, Math.floor(b.x0 - pad)), ox1 = Math.min(img.width - 1, Math.ceil(b.x1 + pad));
  const oy0 = Math.max(0, Math.floor(b.y0 - pad)), oy1 = Math.min(img.height - 1, Math.ceil(b.y1 + pad));
  const sampleBorder = (x: number, y: number) => {
    const i = (y * img.width + x) * 4;
    linearToOklab(SRGB8_TO_LINEAR[img.data[i]], SRGB8_TO_LINEAR[img.data[i + 1]], SRGB8_TO_LINEAR[img.data[i + 2]], lab);
    borderSum[0] += lab[0]; borderSum[1] += lab[1]; borderSum[2] += lab[2];
    borderN++;
  };
  for (let x = ox0; x <= ox1; x += step) { sampleBorder(x, oy0); sampleBorder(x, oy1); }
  for (let y = oy0 + step; y < oy1; y += step) { sampleBorder(ox0, y); sampleBorder(ox1, y); }
  let inkIsA = countA <= countB;
  if (borderN >= 4) {
    const bLab = [borderSum[0] / borderN, borderSum[1] / borderN, borderSum[2] / borderN];
    const dA = (bLab[0] - cA[0]) ** 2 + 2 * ((bLab[1] - cA[1]) ** 2 + (bLab[2] - cA[2]) ** 2);
    const dB = (bLab[0] - cB[0]) ** 2 + 2 * ((bLab[1] - cB[1]) ** 2 + (bLab[2] - cB[2]) ** 2);
    inkIsA = dB < dA; // whichever cluster is closer to the outside border is the background
  }
  const bgCent = inkIsA ? cB : cA;
  const inkPts: { dist: number; r: number; g: number; b: number }[] = [];
  const bgSum = [0, 0, 0];
  let bgN = 0;
  for (let i = 0; i < n; i++) {
    if ((member[i] === 0) === inkIsA) {
      inkPts.push({ dist: d2(pts, i, bgCent), r: rgb[i * 3], g: rgb[i * 3 + 1], b: rgb[i * 3 + 2] });
    } else {
      bgSum[0] += rgb[i * 3]; bgSum[1] += rgb[i * 3 + 1]; bgSum[2] += rgb[i * 3 + 2];
      bgN++;
    }
  }
  // Average only the core ink pixels (farthest from background) so anti-aliased edges on thin text don't tint it.
  inkPts.sort((a, b) => b.dist - a.dist);
  const coreN = Math.max(1, Math.ceil(inkPts.length * 0.35));
  const inkSum = [0, 0, 0];
  for (let i = 0; i < coreN; i++) {
    inkSum[0] += inkPts[i].r; inkSum[1] += inkPts[i].g; inkSum[2] += inkPts[i].b;
  }
  const inkRgb: [number, number, number] = inkPts.length ? [inkSum[0] / coreN, inkSum[1] / coreN, inkSum[2] / coreN] : [255, 255, 255];
  const background: [number, number, number] = bgN ? [bgSum[0] / bgN, bgSum[1] / bgN, bgSum[2] / bgN] : [0, 0, 0];

  // Match flat art's slight saturation boost so warm cream lettering picks yellow alongside cream graphics.
  const sat = 1.4;
  let r = inkRgb[0] / 255, g = inkRgb[1] / 255, bl = inkRgb[2] / 255;
  const yv = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  r = Math.max(0, Math.min(1, yv + (r - yv) * sat));
  g = Math.max(0, Math.min(1, yv + (g - yv) * sat));
  bl = Math.max(0, Math.min(1, yv + (bl - yv) * sat));
  const inkLab = [0, 0, 0];
  linearToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(bl), inkLab);

  // Nearest teletext colour, and nearest non-black one (Level 1 text can't be black; mosaics can).
  const nearest = (from: number) => {
    let best = 7, bd = Infinity;
    for (let p = from; p < 8; p++) {
      const dL = inkLab[0] - PALETTE_LAB[p * 3], da = inkLab[1] - PALETTE_LAB[p * 3 + 1], db = inkLab[2] - PALETTE_LAB[p * 3 + 2];
      const d = dL * dL + 2 * (da * da + db * db);
      if (d < bd) { bd = d; best = p; }
    }
    return best;
  };
  return { ink: nearest(0), text: nearest(1), inkRgb, background };
}

function d2(pts: number[], i: number, c: number[]): number {
  const a = pts[i * 3] - c[0], b = pts[i * 3 + 1] - c[1], d = pts[i * 3 + 2] - c[2];
  return a * a + 2 * (b * b + d * d);
}
