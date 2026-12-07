import { PALETTE_RGB } from '../teletext/constants';

/** What kind of picture an image is, to pick sensible conversion settings when it's loaded. */
export type ImageKind = 'photo' | 'flat' | 'pixel';

export interface Pixels {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export interface Classification {
  kind: ImageKind;
  /** Share of the (opaque) image covered by its 8 main colours. */
  mainColours: number;
  /** Distinct exact colours in the overview. */
  distinct: number;
  /** Size of the art pixels if the image is upscaled pixel art, else 1. */
  block: number;
  /** The teletext colour the image's border is (nearly) all made of, if any: a good page background. */
  border: number | null;
}

/**
 * @param overview the whole image scaled down (nearest neighbour, so no new in-between colours) to ~200 px
 * @param detail a crop of the image at its own resolution (up to ~512 px), to spot upscaled pixel art
 * @param srcW width of the original image
 * @param srcH height of the original image
 */
export function classifyImage(overview: Pixels, detail: Pixels, srcW: number, srcH: number): Classification {
  // ---- colour statistics: how much of the image do a few flat colours cover? -----------------------------
  const hist = new Uint32Array(32768);
  const exact = new Set<number>();
  let total = 0;
  const d = overview.data;
  for (let i = 0; i < overview.width * overview.height * 4; i += 4) {
    if (d[i + 3] < 128) continue;
    hist[((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3)]++;
    if (exact.size <= 4096) exact.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    total++;
  }
  const border = borderColour(overview);
  if (total < 64) return { kind: 'photo', mainColours: 0, distinct: exact.size, block: 1, border };

  // Group near-identical colours (JPEG noise) greedily, biggest first. Flat art is almost entirely a few such
  // groups (logos and cartoons score 0.95+); photos spread over many more (0.75 at most on our samples).
  const bins: number[] = [];
  for (let i = 0; i < hist.length; i++) if (hist[i]) bins.push(i);
  bins.sort((a, b) => hist[b] - hist[a]);
  const clusters: { r: number; g: number; b: number; n: number }[] = [];
  for (const bin of bins) {
    const r = bin >> 10, g = (bin >> 5) & 31, b = bin & 31;
    const c = clusters.find((k) => Math.abs(k.r - r) <= 1 && Math.abs(k.g - g) <= 1 && Math.abs(k.b - b) <= 1);
    if (c) c.n += hist[bin];
    else if (clusters.length < 64) clusters.push({ r, g, b, n: hist[bin] });
  }
  clusters.sort((a, b) => b.n - a.n);
  const mainColours = clusters.slice(0, 8).reduce((s, c) => s + c.n, 0) / total;

  // ---- pixel art: few exact colours, and either small or made of equal-sized blocks ------------------------
  const block = blockSize(detail);
  const small = Math.max(srcW, srcH) <= 256;
  if (exact.size <= 64 && (small || block >= 2)) return { kind: 'pixel', mainColours, distinct: exact.size, block, border };

  return { kind: mainColours >= 0.88 ? 'flat' : 'photo', mainColours, distinct: exact.size, block, border };
}

/** If the image is pixel art scaled up by a whole number, that number (2..12); otherwise 1. */
function blockSize(img: Pixels): number {
  const runs: number[] = [];
  const { data, width, height } = img;
  const rowStep = Math.max(1, Math.floor(height / 64));
  for (let y = 0; y < height; y += rowStep) {
    let start = 0;
    for (let x = 1; x <= width; x++) {
      const i = (y * width + x) * 4, j = i - 4;
      const same = x < width && data[i] === data[j] && data[i + 1] === data[j + 1] && data[i + 2] === data[j + 2] && data[i + 3] === data[j + 3];
      if (same) continue;
      // Only runs that start and end inside the crop: the crop edge cuts the others at random.
      if (start > 0 && x < width) runs.push(x - start);
      start = x;
    }
  }
  if (runs.length < 20) return 1;
  for (let k = 12; k >= 2; k--) {
    let fit = 0;
    for (const r of runs) if (r % k === 0) fit++;
    if (fit / runs.length >= 0.9) return k;
  }
  return 1;
}

/** The palette colour that at least 95% of the outermost pixels are close to, or null. */
function borderColour(img: Pixels): number | null {
  const { data, width, height } = img;
  const counts = new Uint32Array(9); // 8 = transparent or not close to any teletext colour
  let n = 0;
  const visit = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    n++;
    if (data[i + 3] < 128) { counts[8]++; return; }
    let best = 8, bd = 0.05; // must be within ~22% of a teletext colour per channel
    for (let p = 0; p < 8; p++) {
      const dr = (data[i] - PALETTE_RGB[p][0]) / 255, dg = (data[i + 1] - PALETTE_RGB[p][1]) / 255, db = (data[i + 2] - PALETTE_RGB[p][2]) / 255;
      const d = 0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
      if (d < bd) { bd = d; best = p; }
    }
    counts[best]++;
  };
  for (let x = 0; x < width; x++) { visit(x, 0); visit(x, height - 1); }
  for (let y = 1; y < height - 1; y++) { visit(0, y); visit(width - 1, y); }
  for (let p = 0; p < 8; p++) if (counts[p] >= n * 0.95) return p;
  return null;
}
