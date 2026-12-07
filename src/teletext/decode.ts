import { COLS, ROWS, SPACE, isMosaicGraphic } from './constants';

/** What a single cell looks like after applying Level 1 spacing attributes. */
export interface CellAttr {
  /** Raw byte stored in the page. */
  code: number;
  /** Character actually displayed (held mosaic or space for control codes), 0x20-0x7F. */
  show: number;
  /** Display `show` as a mosaic graphic (vs. alphanumeric glyph). */
  mosaic: boolean;
  separated: boolean;
  fg: number;
  bg: number;
  flash: boolean;
  conceal: boolean;
  /** 0 = normal, 1 = top half of double height, 2 = bottom half (row below a double height row). */
  dh: 0 | 1 | 2;
  /** Mode in effect for this cell (graphics vs text) – used by the editor. */
  mosaicMode: boolean;
  /** The row this cell belongs to is hidden by a double-height row above. */
  hiddenByDH: boolean;
}

function blankAttr(): CellAttr {
  return {
    code: SPACE, show: SPACE, mosaic: false, separated: false, fg: 7, bg: 0,
    flash: false, conceal: false, dh: 0, mosaicMode: false, hiddenByDH: false,
  };
}

/**
 * Decode one row of Level 1 data into per-cell display attributes,
 * following the set-at / set-after rules of ETS 300 706 (and matching the zxnet renderer).
 */
export function decodeRow(row: ArrayLike<number>, out: CellAttr[] = Array.from({ length: COLS }, blankAttr)): { cells: CellAttr[]; hasDH: boolean } {
  let fg = 7, nextFg = 7;
  let bg = 0;
  let mosaics = false, nextMosaics = false;
  let separated = false;
  let flash = false, nextFlash = false;
  let conceal = false, nextConceal = false;
  let dh = false, nextDh = false;
  let hold = false, nextHold = false;
  let held = SPACE, heldSep = false;
  let hasDH = false;

  for (let c = 0; c < COLS; c++) {
    const code = row[c] & 0x7f;
    fg = nextFg;
    mosaics = nextMosaics;
    flash = nextFlash;
    conceal = nextConceal;
    dh = nextDh;
    hold = nextHold;
    let show = SPACE;
    let showMosaic = false;
    let showSep = separated;

    if (code < 0x20) {
      switch (code) {
        case 0x01: case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07:
          nextFg = code; nextMosaics = false; nextConceal = false;
          break;
        case 0x08: nextFlash = true; break;
        case 0x09: nextFlash = false; flash = false; break;
        case 0x0c:
          if (dh) { held = SPACE; heldSep = false; }
          nextDh = false;
          break;
        case 0x0d:
          if (!dh) { held = SPACE; heldSep = false; }
          nextDh = true; hasDH = true;
          break;
        case 0x11: case 0x12: case 0x13: case 0x14: case 0x15: case 0x16: case 0x17:
          nextFg = code & 7; nextMosaics = true; nextConceal = false;
          break;
        case 0x18: nextConceal = true; conceal = true; break;
        case 0x19: separated = false; break;
        case 0x1a: separated = true; break;
        case 0x1c: bg = 0; break;
        case 0x1d: bg = fg; break;
        case 0x1e: nextHold = true; hold = true; break;
        case 0x1f: nextHold = false; break;
        default: break; // 0x00, 0x10 (L2.5 only), boxes, ESC: no visible effect here
      }
      if (hold && mosaics) {
        show = held;
        showMosaic = held !== SPACE;
        showSep = heldSep;
      }
      // Alpha colour codes clear the held mosaic (zxnet behaviour; the row is in alpha mode afterwards anyway).
      if (code >= 0x01 && code <= 0x07) { held = SPACE; heldSep = false; }
    } else if (mosaics) {
      show = code;
      if (isMosaicGraphic(code)) {
        showMosaic = true;
        held = code;
        heldSep = separated;
      }
    } else {
      show = code;
    }

    const a = out[c];
    a.code = code;
    a.show = show;
    a.mosaic = showMosaic;
    a.separated = showMosaic && showSep;
    a.fg = fg;
    a.bg = bg;
    a.flash = flash;
    a.conceal = conceal;
    a.dh = dh ? 1 : 0;
    a.mosaicMode = mosaics;
    a.hiddenByDH = false;
  }
  return { cells: out, hasDH };
}

/** Decode the full page, including the Level 1 rule that the row after a double-height row is replaced by the lower halves. */
export function decodePage(page: ArrayLike<number>): CellAttr[][] {
  const rows: CellAttr[][] = [];
  let prevHadDH = false;
  for (let r = 0; r < ROWS; r++) {
    const rowData = Array.from({ length: COLS }, (_, c) => page[r * COLS + c]);
    if (prevHadDH && r > 0) {
      // This row is not displayed: show bottom halves of the row above.
      const above = rows[r - 1];
      const cells = above.map((a) => {
        const b = { ...a };
        b.hiddenByDH = true;
        if (a.dh === 1) {
          b.dh = 2;
        } else {
          b.show = SPACE;
          b.mosaic = false;
        }
        return b;
      });
      // Keep the raw codes of this row so the editor can still see what is stored there.
      cells.forEach((cell, c) => (cell.code = rowData[c] & 0x7f));
      rows.push(cells);
      prevHadDH = false;
      continue;
    }
    const { cells, hasDH } = decodeRow(rowData);
    rows.push(cells);
    prevHadDH = hasDH;
  }
  return rows;
}
