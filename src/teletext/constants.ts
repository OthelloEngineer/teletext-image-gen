export const ROWS = 25;
export const COLS = 40;
export const PAGE_SIZE = ROWS * COLS;

/** Logical cell size in pixels (SAA5050 6x10 dot matrix, doubled). */
export const CELL_W = 12;
export const CELL_H = 20;
export const PAGE_W = COLS * CELL_W; // 480
export const PAGE_H = ROWS * CELL_H; // 500

/** Sextant pixel grid of a full page. */
export const SUB_COLS = COLS * 2; // 80
export const SUB_ROWS = ROWS * 3; // 75

/** Pixel offsets (within a 20px cell) of the three sextant rows: 3/4/3 dot lines, doubled. */
export const SEXTANT_ROW_Y = [0, 6, 14, 20] as const;

/** Level 1 colours: black, red, green, yellow, blue, magenta, cyan, white. */
export const PALETTE_RGB: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 0],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [0, 0, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
];

export const COLOUR_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;

export const SPACE = 0x20;

/** Spacing attribute (control code) values used by Level 1. */
export const Code = {
  ALPHA: 0x00, // + colour 1..7
  FLASH: 0x08,
  STEADY: 0x09,
  END_BOX: 0x0a,
  START_BOX: 0x0b,
  NORMAL_SIZE: 0x0c,
  DOUBLE_HEIGHT: 0x0d,
  MOSAIC: 0x10, // + colour 1..7
  CONCEAL: 0x18,
  CONTIGUOUS: 0x19,
  SEPARATED: 0x1a,
  ESC: 0x1b,
  BLACK_BG: 0x1c,
  NEW_BG: 0x1d,
  HOLD: 0x1e,
  RELEASE: 0x1f,
} as const;

/** Short mnemonic for each control code, for the "show codes" overlay. */
export const CODE_MNEMONIC: string[] = [
  'aK', 'aR', 'aG', 'aY', 'aB', 'aM', 'aC', 'aW',
  'Fl', 'St', 'Eb', 'Sb', 'Nh', 'Dh', 'Dw', 'Ds',
  'mK', 'mR', 'mG', 'mY', 'mB', 'mM', 'mC', 'mW',
  'Cn', 'Ct', 'Sp', 'Es', 'Bb', 'Nb', 'Hm', 'Rm',
];

export const CODE_NAME: string[] = [
  'Alpha black (L2.5)', 'Alpha red', 'Alpha green', 'Alpha yellow', 'Alpha blue', 'Alpha magenta', 'Alpha cyan', 'Alpha white',
  'Flash', 'Steady', 'End box', 'Start box', 'Normal height', 'Double height', 'Double width (L2.5)', 'Double size (L2.5)',
  'Mosaic black (L2.5)', 'Mosaic red', 'Mosaic green', 'Mosaic yellow', 'Mosaic blue', 'Mosaic magenta', 'Mosaic cyan', 'Mosaic white',
  'Conceal', 'Contiguous mosaics', 'Separated mosaics', 'Escape', 'Black background', 'New background', 'Hold mosaics', 'Release mosaics',
];

/** Sextant bit layout: bit0 TL, bit1 TR, bit2 ML, bit3 MR, bit4 BL, bit5 BR. */
export function sextantToCode(bits: number): number {
  return 0x20 | (bits & 0x1f) | ((bits & 0x20) << 1);
}

/** True if the code is a G1 mosaic graphic (bit 6 set): 0x20-0x3F, 0x60-0x7F. */
export function isMosaicGraphic(code: number): boolean {
  return code >= 0x20 && (code & 0x20) !== 0;
}

export function codeToSextant(code: number): number {
  return (code & 0x1f) | ((code & 0x40) >> 1);
}
