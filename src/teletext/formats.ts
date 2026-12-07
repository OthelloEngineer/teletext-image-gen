import { COLS, PAGE_SIZE, ROWS, SPACE } from './constants';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * An empty page. With a background colour, every row starts with the codes for it: white needs only
 * "new background" in column 0 (the default text colour is white); other colours need their colour code
 * first, so column 0 stays black.
 */
export function blankPage(background = 0): Uint8Array {
  const p = new Uint8Array(PAGE_SIZE).fill(SPACE);
  if (background) {
    for (let r = 0; r < 25; r++) {
      if (background === 7) p[r * 40] = 0x1d;
      else { p[r * 40] = background; p[r * 40 + 1] = 0x1d; }
    }
  }
  return p;
}

/**
 * Encode a page as an edit.tf compatible hash payload ("0:" + 1167 base64url chars),
 * as used by edit.tf and the zxnet.co.uk teletext editor.
 */
export function encodeHash(page: ArrayLike<number>, charsetMeta = 0): string {
  const totalBits = PAGE_SIZE * 7;
  const digits = new Uint8Array(Math.ceil(totalBits / 6));
  for (let i = 0; i < PAGE_SIZE; i++) {
    const v = page[i] & 0x7f;
    for (let bit = 0; bit < 7; bit++) {
      const n = i * 7 + bit;
      if ((v >> (6 - bit)) & 1) digits[Math.floor(n / 6)] |= 1 << (5 - (n % 6));
    }
  }
  let s = `${charsetMeta}:`;
  for (const d of digits) s += B64[d];
  return s;
}

/** Decode an edit.tf / zxnet hash (with or without leading URL / '#'). Returns null if it doesn't look like one. */
export function decodeHash(input: string): Uint8Array | null {
  let hash = input.trim();
  const hashPos = hash.indexOf('#');
  if (hashPos >= 0) hash = hash.slice(hashPos + 1);
  const parts = hash.split(':');
  if (parts.length < 2) return null;
  const data = parts[1];
  if (!/^[A-Za-z0-9_-]+$/.test(data) || data.length < 100) return null;
  const page = blankPage();
  for (let i = 0; i < PAGE_SIZE; i++) {
    let v = 0;
    for (let bit = 0; bit < 7; bit++) {
      const n = i * 7 + bit;
      const ch = data[Math.floor(n / 6)];
      const d = ch === undefined ? 0 : B64.indexOf(ch);
      v = (v << 1) | ((d >> (5 - (n % 6))) & 1);
    }
    page[i] = v;
  }
  return page;
}

export const ZXNET_EDITOR_URL = 'https://zxnet.co.uk/teletext/editor/';
export const EDITTF_URL = 'https://edit.tf/';

export function zxnetUrl(page: ArrayLike<number>): string {
  return `${ZXNET_EDITOR_URL}#${encodeHash(page)}`;
}

export function editTfUrl(page: ArrayLike<number>): string {
  return `${EDITTF_URL}#${encodeHash(page)}`;
}

export interface TTIOptions {
  /** Page number as hex value, e.g. 0x100. */
  pageNumber?: number;
  description?: string;
  /** Include row 0 (the header row). Real broadcast systems generate their own header. */
  includeRow0?: boolean;
}

/** Export a page as a 7-bit .tti file (control codes escaped as ESC + code + 0x40), as zxnet and vbit2 use. */
export function toTTI(page: ArrayLike<number>, opts: TTIOptions = {}): string {
  const pn = (opts.pageNumber ?? 0x100).toString(16).toUpperCase().padStart(3, '0');
  const lines = [
    `DE,${(opts.description ?? 'Teletext Transposer').replace(/[\r\n]/g, ' ')}`,
    'PS,8000',
    `PN,${pn}00`,
    'SC,0000',
  ];
  for (let r = opts.includeRow0 ? 0 : 1; r < ROWS; r++) {
    let row = '';
    let blank = true;
    for (let c = 0; c < COLS; c++) {
      const v = page[r * COLS + c] & 0x7f;
      if (v !== SPACE) blank = false;
      row += v < 0x20 ? `\x1b${String.fromCharCode(v + 0x40)}` : String.fromCharCode(v);
    }
    if (!blank) lines.push(`OL,${r},${row}`);
  }
  return lines.join('\r\n') + '\r\n';
}

/** Parse the first page of a .tti file (accepts ESC-escaped and high-bit-set control codes). */
export function fromTTI(text: string): Uint8Array {
  const page = blankPage();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('OL,')) continue;
    const comma = line.indexOf(',', 3);
    if (comma < 0) continue;
    const r = parseInt(line.slice(3, comma), 10);
    if (!(r >= 0 && r < ROWS)) continue;
    const data = line.slice(comma + 1);
    let c = 0;
    for (let i = 0; i < data.length && c < COLS; i++) {
      let v = data.charCodeAt(i);
      if (v === 0x1b && i + 1 < data.length) {
        v = (data.charCodeAt(++i) - 0x40) & 0x7f;
      } else {
        v &= 0x7f;
      }
      page[r * COLS + c++] = v;
    }
  }
  return page;
}

/** Raw 25x40 bytes, as imported by the zxnet editor's .bin option. */
export function toBin(page: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(PAGE_SIZE);
  for (let i = 0; i < PAGE_SIZE; i++) out[i] = page[i] & 0x7f;
  return out;
}

export function fromBin(data: Uint8Array): Uint8Array {
  const page = blankPage();
  const n = Math.min(PAGE_SIZE, data.length);
  for (let i = 0; i < n; i++) page[i] = data[i] & 0x7f;
  return page;
}
