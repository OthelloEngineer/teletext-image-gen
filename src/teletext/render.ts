import { CELL_H, CELL_W, COLS, PAGE_H, PAGE_W, PALETTE_RGB, ROWS, codeToSextant } from './constants';
import { decodePage, type CellAttr } from './decode';
import { GLYPH_ROWS } from './glyphs';

export interface RenderOptions {
  /** Show concealed characters. */
  reveal?: boolean;
  /** Phase of flashing characters: false hides them. */
  flashOn?: boolean;
}

const PALETTE32 = new Uint32Array(8);
{
  const view = new DataView(new ArrayBuffer(4));
  PALETTE_RGB.forEach(([r, g, b], i) => {
    view.setUint8(0, r); view.setUint8(1, g); view.setUint8(2, b); view.setUint8(3, 255);
    PALETTE32[i] = view.getUint32(0, true);
  });
}

/** Sextant row (0..2) for a y coordinate within a 20px cell. */
function sextantRow(y: number): number {
  return y < 6 ? 0 : y < 14 ? 1 : 2;
}

/** Is pixel (x, y) of a 12x20 cell lit for the given mosaic? */
export function mosaicPixel(bits: number, x: number, y: number, separated: boolean): boolean {
  const sx = x < 6 ? 0 : 1;
  const sy = sextantRow(y);
  if (!(bits & (1 << (sy * 2 + sx)))) return false;
  if (!separated) return true;
  const bx = x - sx * 6;
  if (bx < 2) return false;
  // 2px gap at the bottom of each sextant row
  return !(y === 4 || y === 5 || y === 12 || y === 13 || y === 18 || y === 19);
}

/** Is pixel (x, y) of a 12x20 cell lit for an alphanumeric glyph? */
export function glyphPixel(code: number, x: number, y: number): boolean {
  return (GLYPH_ROWS[(code - 0x20) * 20 + y] & (1 << (11 - x))) !== 0;
}

/**
 * Render a page into an RGBA buffer of PAGE_W x PAGE_H (480x500) logical pixels.
 * Pure function – works in browsers, workers and Node.
 */
export function renderPage(page: ArrayLike<number>, out: Uint8ClampedArray, opts: RenderOptions = {}, attrs?: CellAttr[][]): CellAttr[][] {
  const rows = attrs ?? decodePage(page);
  const px = new Uint32Array(out.buffer, out.byteOffset, PAGE_W * PAGE_H);
  const flashOn = opts.flashOn ?? true;
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const a = rows[r][c];
      let show = a.show;
      if (a.conceal && !opts.reveal) show = 0x20;
      const fgHidden = a.flash && !flashOn;
      const fg = PALETTE32[a.fg & 7];
      const bg = PALETTE32[a.bg & 7];
      const bits = a.mosaic ? codeToSextant(show) : 0;
      const x0 = c * CELL_W, y0 = r * CELL_H;
      for (let y = 0; y < CELL_H; y++) {
        // Double height: stretch the top (dh=1) or bottom (dh=2) half of the glyph over the cell.
        const gy = a.dh === 0 ? y : (y >> 1) + (a.dh === 2 ? 10 : 0);
        const base = (y0 + y) * PAGE_W + x0;
        for (let x = 0; x < CELL_W; x++) {
          let on = false;
          if (!fgHidden && show !== 0x20) {
            on = a.mosaic ? mosaicPixel(bits, x, gy, a.separated) : glyphPixel(show, x, gy);
          }
          px[base + x] = on ? fg : bg;
        }
      }
    }
  }
  return rows;
}

/** Does any cell on the page flash? (So the UI knows whether it needs an animation timer.) */
export function pageHasFlash(attrs: CellAttr[][]): boolean {
  return attrs.some((row) => row.some((a) => a.flash && a.show !== 0x20));
}
