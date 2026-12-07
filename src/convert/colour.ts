import { PALETTE_RGB } from '../teletext/constants';

export function srgbToLinear(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(v: number): number {
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/** Linear sRGB (0..1) -> OKLab. */
export function linearToOklab(r: number, g: number, b: number, out: Float32Array | number[], o = 0): void {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[o] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  out[o + 1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  out[o + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
}

/** Lookup table: 8-bit sRGB -> linear. */
export const SRGB8_TO_LINEAR = new Float32Array(256).map((_, i) => srgbToLinear(i / 255));

/** OKLab coordinates of the 8 teletext colours, packed [L,a,b] x 8. */
export const PALETTE_LAB = new Float32Array(24);
PALETTE_RGB.forEach(([r, g, b], i) => {
  linearToOklab(SRGB8_TO_LINEAR[r], SRGB8_TO_LINEAR[g], SRGB8_TO_LINEAR[b], PALETTE_LAB, i * 3);
});

/** Linear RGB of the 8 teletext colours (all components 0 or 1). */
export const PALETTE_LIN = new Float32Array(24);
PALETTE_RGB.forEach(([r, g, b], i) => {
  PALETTE_LIN[i * 3] = SRGB8_TO_LINEAR[r];
  PALETTE_LIN[i * 3 + 1] = SRGB8_TO_LINEAR[g];
  PALETTE_LIN[i * 3 + 2] = SRGB8_TO_LINEAR[b];
});
