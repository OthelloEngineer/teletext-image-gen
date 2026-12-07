import { CODE_TO_UNICODE } from './glyphs';

/** Unicode -> teletext code for characters the English G0 set can show. */
const DIRECT = new Map<string, number>();
for (let i = 0; i < CODE_TO_UNICODE.length; i++) DIRECT.set(CODE_TO_UNICODE[i], 0x20 + i);

/** Nearest stand-ins for characters the UK set lacks. */
const FALLBACK: Record<string, string> = {
  '[': '(', ']': ')', '{': '(', '}': ')', '\\': '/', '^': '↑', '_': '-', '`': "'", '|': '‖', '~': '-',
  '–': '-', '‘': "'", '’': "'", '“': '"', '”': '"', '…': '.', '•': '*', '·': '.', '×': 'x', '€': 'E', '°': 'o',
};

/** Map a typed or recognised character to a teletext code, or null if there is no sensible equivalent. */
export function charToCode(ch: string): number | null {
  const direct = DIRECT.get(ch);
  if (direct !== undefined) return direct;
  const fb = FALLBACK[ch];
  if (fb) return DIRECT.get(fb) ?? null;
  // strip accents: é -> e
  const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (base !== ch && base.length === 1) return DIRECT.get(base) ?? null;
  return null;
}

export function textToCodes(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const code = charToCode(ch);
    if (code !== null) out.push(code);
  }
  return out;
}

export function codeToChar(code: number): string {
  return code >= 0x20 && code < 0x80 ? CODE_TO_UNICODE[code - 0x20] : ' ';
}
