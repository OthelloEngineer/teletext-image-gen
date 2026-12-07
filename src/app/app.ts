import { COLS, PAGE_H, PAGE_W, PALETTE_RGB, ROWS, SPACE, SUB_COLS, SUB_ROWS, codeToSextant, isMosaicGraphic, sextantToCode } from '../teletext/constants';
import { decodePage, type CellAttr } from '../teletext/decode';
import { blankPage, decodeHash, encodeHash } from '../teletext/formats';
import { charToCode, textToCodes } from '../teletext/charmap';
import type { Lock, Region } from '../convert/convert';
import { fitPlacement, logicalDrawRect, type FitMode, type Placement } from '../convert/placement';
import { ConverterClient } from '../convert/client';
import type { ConvertResponse } from '../convert/worker';
import { findText, type TextLine } from '../ocr/ocr';
import { alignLetterCentres, mosaicLetterPixels, paintOutTextRect } from '../convert/lettering';
import { PageView, normRect, type CellRect } from '../ui/view';
import { PRESETS, loadSettings, presetSettings, saveSettings, type PresetId, type Settings } from './settings';
import { classifyImage, type Classification, type ImageKind } from '../convert/classify';

export type Tool = 'place' | 'region' | 'pixel' | 'fill' | 'text' | 'select';
export type Tab = 'source' | 'convert' | 'edit' | 'export';

/** A cell the user changed. Requirements make the converter keep it looking the same when it re-runs. */
export interface EditCell {
  code: number;
  mode?: 'alpha' | 'mosaic';
  fg?: number;
}

export interface SourceImage {
  bitmap: ImageBitmap;
  name: string;
  width: number;
  height: number;
  thumbUrl: string;
}

interface Snapshot {
  background: Uint8Array;
  edits: [number, EditCell][];
  page: Uint8Array;
  source: SourceImage | null;
  placement: Placement;
  region: Region;
  textLines: TextLine[];
}

interface Clipboard {
  w: number;
  h: number;
  cells: EditCell[];
}

export interface Stats {
  controlCells: number;
  holdCodes: number;
  ms: number;
}

export const REGION_PRESETS: { id: string; label: string; region: Region }[] = [
  { id: 'below-header', label: 'Rows 1–24', region: { col: 0, row: 1, cols: 40, rows: 24 } },
  { id: 'full', label: 'Full page', region: { col: 0, row: 0, cols: 40, rows: 25 } },
  { id: 'left', label: 'Left half', region: { col: 0, row: 1, cols: 20, rows: 24 } },
  { id: 'right', label: 'Right half', region: { col: 20, row: 1, cols: 20, rows: 24 } },
  { id: 'body', label: 'Rows 4–21', region: { col: 0, row: 4, cols: 40, rows: 18 } },
];

const ESC_CODES: Record<string, number> = {
  r: 0x01, g: 0x02, y: 0x03, b: 0x04, m: 0x05, c: 0x06, w: 0x07,
  R: 0x11, G: 0x12, Y: 0x13, B: 0x14, M: 0x15, C: 0x16, W: 0x17,
  n: 0x1d, k: 0x1c, d: 0x0d, D: 0x0c, f: 0x08, F: 0x09, h: 0x1e, H: 0x1f, s: 0x1a, S: 0x19, x: 0x18,
};
export const ESC_HELP: [string, string][] = [
  ['r g y b m c w', 'text colour'],
  ['R G Y B M C W', 'graphics colour'],
  ['n / k', 'new / black background'],
  ['d / D', 'double / normal height'],
  ['h / H', 'hold / release mosaics'],
  ['s / S', 'separated / contiguous'],
  ['f / F', 'flash / steady'],
  ['x', 'conceal'],
];

export class App {
  // ---- document ----------------------------------------------------------------------------------------
  /** Page content that isn't produced by the converter (blank, imported, or merged earlier images). */
  background: Uint8Array = blankPage();
  /** Cells changed by hand while an image is loaded. */
  edits = new Map<number, EditCell>();
  /** Last converter output (includes locked edits). */
  converted: Uint8Array | null = null;
  /** What is shown and exported. */
  page: Uint8Array = blankPage();
  attrs: CellAttr[][] = decodePage(this.page);

  // ---- source image ----------------------------------------------------------------------------------
  source: SourceImage | null = null;
  placement: Placement = { x: 0, y: 0, scale: 1 };
  fitMode: FitMode = 'fit';
  region: Region = { ...REGION_PRESETS[0].region };
  aspect = 1.2;
  settings: Settings = loadSettings();
  textLines: TextLine[] = [];
  ocrStatus = '';
  ocrBusy = false;
  /** Another text detection was asked for while one ran (e.g. a new image was loaded). */
  private ocrAgain = false;
  stats: Stats | null = null;
  converting = false;

  // ---- editor ------------------------------------------------------------------------------------------
  tab: Tab = 'source';
  tool: Tool = 'place';
  cursor = { r: 1, c: 0 };
  selection: CellRect | null = null;
  textColour = 7;
  /** 0 = keep each cell's colour; 1..7 = paint in this colour (needs an image, the converter adds the codes). */
  paintColour = 0;
  showEdits = false;
  compare = false;
  private clipboard: Clipboard | null = null;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private typingBurst = false;
  private escPending = false;
  private typeStartCol = 0;

  private converter = new ConverterClient((r) => this.onConverted(r));
  private convertTimer: number | null = null;
  private listeners = new Set<() => void>();
  private statusMessage = '';
  private statusTimer: number | null = null;
  private hover: { r: number; c: number } | null = null;
  private ghostCanvas = document.createElement('canvas');

  constructor(readonly view: PageView, private statusEl: HTMLElement) {
    this.ghostCanvas.width = PAGE_W;
    this.ghostCanvas.height = PAGE_H;
    const fromHash = decodeHash(location.hash);
    if (fromHash) this.background = fromHash;
    this.compose();
  }

  // ---- change notification ---------------------------------------------------------------------------
  onChange(fn: () => void) {
    this.listeners.add(fn);
  }
  notify() {
    for (const fn of this.listeners) fn();
    this.updateOverlays();
    this.renderStatus();
  }

  // ---- composing the visible page ------------------------------------------------------------------
  compose() {
    const p = (this.source && this.converted ? this.converted : this.background).slice();
    if (this.source) for (const [i, e] of this.edits) p[i] = e.code;
    this.setPage(p);
  }

  private setPage(p: Uint8Array) {
    this.page = p;
    this.attrs = decodePage(p);
    this.view.setPage(p);
    this.persistSoon();
  }

  private persistTimer: number | null = null;
  private persistSoon() {
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => {
      history.replaceState(null, '', '#' + encodeHash(this.page));
    }, 400);
  }

  // ---- source image ----------------------------------------------------------------------------------
  async loadImage(file: Blob, name: string) {
    let bitmap = await createImageBitmap(file);
    const look = classifyBitmap(bitmap);
    const max = 2048;
    if (Math.max(bitmap.width, bitmap.height) > max) {
      const k = max / Math.max(bitmap.width, bitmap.height);
      const resized = await createImageBitmap(bitmap, {
        resizeWidth: Math.round(bitmap.width * k), resizeHeight: Math.round(bitmap.height * k), resizeQuality: 'high',
      });
      bitmap.close();
      bitmap = resized;
    }
    this.pushHistory();
    if (!this.source) {
      // Start a new image layer on top of whatever the page holds now.
      this.background = this.page.slice();
      this.edits.clear();
    } else {
      URL.revokeObjectURL(this.source.thumbUrl);
    }
    this.source = { bitmap, name, width: bitmap.width, height: bitmap.height, thumbUrl: URL.createObjectURL(file) };
    this.converted = null;
    this.textLines = [];
    this.ocrStatus = '';
    this.placement = fitPlacement(bitmap.width, bitmap.height, this.region, this.aspect, this.fitMode);
    this.setTab('convert');
    // Start from the settings that suit this kind of picture.
    const preset: PresetId = look.kind;
    // Fill the rest of the page with the image's own background colour (a logo on white stays on white).
    this.settings = { ...presetSettings(preset, this.settings), matte: look.border ?? 0 };
    saveSettings(this.settings);
    this.flash(`Looks like ${KIND_NAMES[look.kind]}: using ${PRESETS[preset].label}. Not right? Change Image type.`, 6000);
    this.requestConvert();
    if (preset === 'flat') void this.runOcr();
    this.notify();
  }

  /** Remove the image; your edits stay on the page. */
  removeImage() {
    if (!this.source) return;
    this.pushHistory();
    const p = this.background.slice();
    for (const [i, e] of this.edits) p[i] = e.code;
    this.background = p;
    this.edits.clear();
    this.source = null;
    this.converted = null;
    this.textLines = [];
    this.stats = null;
    this.compose();
    this.notify();
  }

  /** Turn the converted image into ordinary page content (so another image can be added). */
  mergeImage() {
    if (!this.source) return;
    this.pushHistory();
    this.background = this.page.slice();
    this.edits.clear();
    this.source = null;
    this.converted = null;
    this.textLines = [];
    this.stats = null;
    this.compose();
    this.flash('Image merged into the page. Load another image to add it on top.');
    this.notify();
  }

  fit(mode: FitMode) {
    if (!this.source) return;
    this.fitMode = mode;
    this.placement = fitPlacement(this.source.width, this.source.height, this.region, this.aspect, mode);
    this.requestConvert();
    this.notify();
  }

  /** Zoom relative to "fit", keeping the region centre fixed. */
  get zoom(): number {
    if (!this.source) return 1;
    const f = fitPlacement(this.source.width, this.source.height, this.region, this.aspect, 'fit');
    return this.placement.scale / f.scale;
  }

  setZoom(z: number, anchor?: { x: number; y: number }) {
    if (!this.source) return;
    const f = fitPlacement(this.source.width, this.source.height, this.region, this.aspect, 'fit');
    const newScale = f.scale * z;
    const a = anchor ?? {
      x: (this.region.col + this.region.cols / 2) * 12 * this.aspect,
      y: (this.region.row + this.region.rows / 2) * 20,
    };
    const k = newScale / this.placement.scale;
    this.placement = { scale: newScale, x: a.x - (a.x - this.placement.x) * k, y: a.y - (a.y - this.placement.y) * k };
    this.requestConvert();
    this.notify();
  }

  setRegion(r: Region, refit = true) {
    this.region = { ...r };
    if (refit && this.source) this.placement = fitPlacement(this.source.width, this.source.height, this.region, this.aspect, this.fitMode);
    this.requestConvert();
    this.notify();
  }

  setAspect(a: number) {
    this.aspect = a;
    this.view.setAspect(a);
    if (this.source) this.placement = fitPlacement(this.source.width, this.source.height, this.region, this.aspect, this.fitMode);
    this.requestConvert();
    this.notify();
  }

  // ---- settings -----------------------------------------------------------------------------------------
  updateSettings(patch: Partial<Settings>, markCustom = true) {
    this.settings = { ...this.settings, ...patch };
    if (markCustom && !('preset' in patch)) this.settings.preset = 'custom';
    saveSettings(this.settings);
    this.requestConvert();
    this.notify();
  }

  applyPreset(id: PresetId) {
    this.settings = presetSettings(id, this.settings);
    saveSettings(this.settings);
    this.requestConvert();
    if (id === 'flat' && this.source && !this.textLines.length && !this.ocrBusy) void this.runOcr();
    this.notify();
  }

  // ---- conversion ---------------------------------------------------------------------------------------
  /** Debounced conversion request (edits that need codes re-routed). */
  scheduleConvert(delay = 300) {
    if (!this.source) return;
    if (this.convertTimer !== null) window.clearTimeout(this.convertTimer);
    this.convertTimer = window.setTimeout(() => {
      this.convertTimer = null;
      this.requestConvert();
    }, delay);
  }

  requestConvert() {
    if (!this.source) return;
    const raster = this.drawRaster(this.ghostCanvas, true);
    const base = this.background.slice();
    for (const [i, e] of this.edits) base[i] = e.code;
    const text = this.textLocks();
    const locks: Lock[] = text.locks;
    // Edits override detected text.
    const editLocks: Lock[] = [];
    for (const [i, e] of this.edits) editLocks.push({ row: Math.floor(i / COLS), col: i % COLS, code: e.code, mode: e.mode, fg: e.fg });
    const taken = new Set(editLocks.map((l) => l.row * COLS + l.col));
    const merged = locks.filter((l) => !taken.has(l.row * COLS + l.col)).concat(editLocks);
    const s = this.settings;
    this.converting = true;
    this.renderStatus();
    this.converter.request({
      raster,
      target: {
        sampling: s.sampling,
        matte: PALETTE_RGB[s.matte] as [number, number, number],
        brightness: s.brightness, contrast: s.contrast, saturation: s.saturation, gamma: s.gamma,
        sharpen: s.sharpen, autoLevels: s.autoLevels, lineWeight: s.lineWeight,
        paint: this.mosaicLetterPaint() ?? undefined,
      },
      convert: {
        region: this.region,
        dither: s.dither,
        ditherStrength: s.ditherStrength,
        allowHold: s.allowHold,
        colours: s.colours,
        chromaWeight: s.chromaWeight,
        ditherNoise: s.ditherNoise,
        ditherGamma: s.ditherGamma,
        base,
        keepOutside: true,
        locks: merged,
        doubleHeightRows: text.dhRows,
      },
    });
  }

  /** Draw the placed source image at the page's logical resolution. Also used for the compare/ghost overlay. */
  private drawRaster(canvas: HTMLCanvasElement, paintOutText = false): Uint8ClampedArray {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, PAGE_W, PAGE_H);
    if (!this.source) return new Uint8ClampedArray(PAGE_W * PAGE_H * 4);
    const d = logicalDrawRect(this.source.width, this.source.height, this.placement, this.aspect);
    ctx.imageSmoothingEnabled = this.settings.sampling !== 'sharp';
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.source.bitmap, d.x, d.y, d.w, d.h);
    const data = ctx.getImageData(0, 0, PAGE_W, PAGE_H).data;
    if (paintOutText) {
      // Lines that become real text or mosaic letters are painted out of the image using their local
      // surrounding background so the mosaics don't redraw the original lettering or punch holes in artwork.
      const p = this.placement, a = this.aspect;
      for (const l of this.textLines) {
        if (!l.enabled) continue;
        const pad = 0.14 * (l.bbox.y1 - l.bbox.y0);
        paintOutTextRect(data, {
          x0: (p.x + (l.bbox.x0 - pad) * p.scale) / a,
          y0: p.y + (l.bbox.y0 - pad) * p.scale,
          x1: (p.x + (l.bbox.x1 + pad) * p.scale) / a,
          y1: p.y + (l.bbox.y1 + pad) * p.scale,
        }, l.background, l.inkRgb);
      }
    }
    return data;
  }

  private onConverted(res: ConvertResponse) {
    if (!this.source) return;
    this.converting = false;
    this.converted = res.page;
    let controlCells = 0, holdCodes = 0;
    for (let r = this.region.row; r < this.region.row + this.region.rows; r++) {
      for (let c = 0; c < COLS; c++) {
        const v = res.page[r * COLS + c];
        if (v < 0x20) controlCells++;
        if (v === 0x1e) holdCodes++;
      }
    }
    this.stats = { controlCells, holdCodes, ms: res.ms };
    this.compose();
    this.notify();
  }

  // ---- text detection ------------------------------------------------------------------------------
  async runOcr() {
    if (!this.source) return;
    if (this.ocrBusy) {
      this.ocrAgain = true;
      return;
    }
    const source = this.source;
    this.ocrBusy = true;
    this.ocrStatus = 'Loading text recognition…';
    this.notify();
    try {
      // Only look at the part of the image that lands inside the image area.
      const p = this.placement, a = this.aspect;
      const rx0 = this.region.col * 12 * a, ry0 = this.region.row * 20;
      const rx1 = rx0 + this.region.cols * 12 * a, ry1 = ry0 + this.region.rows * 20;
      const crop = {
        x0: Math.max(0, (rx0 - p.x) / p.scale), y0: Math.max(0, (ry0 - p.y) / p.scale),
        x1: Math.min(this.source.width, (rx1 - p.x) / p.scale), y1: Math.min(this.source.height, (ry1 - p.y) / p.scale),
      };
      const lines = await findText(this.source.bitmap, crop.x1 > crop.x0 && crop.y1 > crop.y0 ? crop : null, (pr) => {
        this.ocrStatus = `${pr.status[0].toUpperCase()}${pr.status.slice(1)}… ${Math.round(pr.progress * 100)}%`;
        this.notify();
      });
      if (this.source !== source) { this.ocrStatus = ''; return; } // a different image was loaded meanwhile
      // About one row tall: normal text. About two rows: double height. Bigger (or wide display lettering):
      // redrawn as mosaic letters (sampled as picture they'd blur; drawn they stay crisp and keep their colour).
      // Very large lettering samples well as picture, so it is offered but starts switched off.
      for (const l of lines) {
        const k = this.lineScale(l);
        const charCells = (((l.bbox.x1 - l.bbox.x0) * p.scale) / a / 12) / Math.max(1, l.text.length);
        l.size = k < 1.5 ? 'normal' : k < 2.3 && !(k >= 2.0 && charCells >= 1.8) ? 'double' : 'mosaic';
        l.enabled = k < 5;
        if (l.size !== 'mosaic' && l.colour === 0) l.colour = l.textColour;
      }
      // If a double-height line would steal the row of a neighbouring text line (e.g. a title directly above
      // a subtitle), demote it to normal height so both lines stay visible.
      const rg = this.region;
      const lineRow = (l: TextLine) => {
        const cy = p.y + ((l.bbox.y0 + l.bbox.y1) / 2) * p.scale;
        return l.size === 'double'
          ? Math.max(rg.row, Math.min(rg.row + rg.rows - 2, Math.round(cy / 20 - 1)))
          : Math.floor(cy / 20);
      };
      for (const l of lines) {
        if (!l.enabled || l.size !== 'double') continue;
        const r = lineRow(l);
        const collides = lines.some((other) => {
          if (other === l || !other.enabled || other.size === 'mosaic') return false;
          const or = lineRow(other);
          return or === r || or === r + 1;
        });
        if (collides) l.size = 'normal';
      }
      this.textLines = lines;
      this.ocrStatus = lines.length ? '' : 'No readable text found.';
      this.requestConvert();
    } catch (err) {
      console.error(err);
      this.ocrStatus = 'Text recognition could not load. It needs an internet connection the first time.';
    } finally {
      this.ocrBusy = false;
      if (this.ocrAgain) {
        this.ocrAgain = false;
        if (this.source && this.source !== source) void this.runOcr();
      }
      this.notify();
    }
  }

  lineHeightRows(l: TextLine): number {
    return ((l.bbox.y1 - l.bbox.y0) * this.placement.scale) / 20;
  }

  /**
   * How big a line's lettering is compared with normal teletext text. Teletext capitals are 14 of a cell's
   * 20 pixel lines; with descenders (g, j, p, q, y) the letters span about 18.
   */
  lineScale(l: TextLine): number {
    const h = (l.bbox.y1 - l.bbox.y0) * this.placement.scale;
    return h / (/[gjpqy,;]/.test(l.text) ? 18 : 14);
  }

  updateTextLine(id: number, patch: Partial<TextLine>) {
    this.textLines = this.textLines.map((l) => {
      if (l.id !== id) return l;
      const n = { ...l, ...patch };
      if (n.size !== 'mosaic' && n.colour === 0) n.colour = n.textColour; // text can't be black
      return n;
    });
    this.scheduleConvert(150);
    this.notify();
  }

  /**
   * Mosaic letters, drawn straight onto the mosaic grid (one palette index per sextant, 255 = none), so
   * the conversion reproduces them exactly. Null if there are none.
   */
  private mosaicLetterPaint(): Uint8Array | null {
    const lines = this.textLines.filter((l) => l.enabled && l.size === 'mosaic');
    if (!lines.length) return null;
    const paint = new Uint8Array(SUB_COLS * SUB_ROWS).fill(255);
    const p = this.placement, a = this.aspect;
    const x = (sx: number) => (p.x + sx * p.scale) / a, y = (sy: number) => p.y + sy * p.scale;
    for (const l of lines) {
      const box = { x0: x(l.bbox.x0), y0: y(l.bbox.y0), x1: x(l.bbox.x1), y1: y(l.bbox.y1) };
      const centres = alignLetterCentres(l.text, l.letters.map((t) => ({ ch: t.ch, x0: x(t.bbox.x0), x1: x(t.bbox.x1) })));
      for (const { X, Y } of mosaicLetterPixels(l.text, box, centres)) paint[Y * SUB_COLS + X] = l.colour;
    }
    return paint;
  }

  /** Where each enabled text line goes on the page, as locked cells (plus the rows that become double height). */
  private textLocks(): { locks: Lock[]; dhRows: number[] } {
    const locks: Lock[] = [];
    const dhRows: number[] = [];
    const used = new Set<number>();
    const p = this.placement, a = this.aspect, rg = this.region;
    // Double-height lines first: they claim two whole rows.
    const ordered = [...this.textLines].sort((x, y) => (x.size === 'double' ? 0 : 1) - (y.size === 'double' ? 0 : 1));
    for (const l of ordered) {
      if (!l.enabled || l.size === 'mosaic') continue; // mosaic letters are drawn into the image instead
      const codes = textToCodes(l.text).slice(0, rg.cols - 1);
      if (!codes.length) continue;
      const cy = p.y + ((l.bbox.y0 + l.bbox.y1) / 2) * p.scale;
      const cx = (p.x + ((l.bbox.x0 + l.bbox.x1) / 2) * p.scale) / a;
      const dh = l.size === 'double';
      // a double-height line is centred on the boundary between its two rows
      let row = dh ? Math.round(cy / 20 - 1) : Math.floor(cy / 20);
      if (dh) row = Math.max(rg.row, Math.min(rg.row + rg.rows - 2, row));
      if (row < rg.row || row >= rg.row + rg.rows) continue;
      let col = Math.round(cx / 12 - codes.length / 2);
      col = Math.max(Math.max(dh ? 2 : 1, rg.col), Math.min(rg.col + rg.cols - codes.length, col));
      if (dh) {
        if ([0, 1].some((k) => [...Array(COLS).keys()].some((c) => used.has((row + k) * COLS + c)))) continue;
        for (let k = 0; k < 2; k++) for (let c = 0; c < COLS; c++) used.add((row + k) * COLS + c);
        dhRows.push(row);
      } else {
        const cells = codes.map((_, i) => row * COLS + col + i);
        if (cells.some((i) => used.has(i))) continue;
        cells.forEach((i) => used.add(i));
      }
      codes.forEach((code, i) => locks.push({ row, col: col + i, code, mode: 'alpha', fg: l.colour }));
    }
    return { locks, dhRows };
  }

  // ---- history -----------------------------------------------------------------------------------------
  private snapshot(): Snapshot {
    return {
      background: this.background.slice(),
      edits: [...this.edits].map(([i, e]) => [i, { ...e }]),
      page: this.page.slice(),
      source: this.source,
      placement: { ...this.placement },
      region: { ...this.region },
      textLines: this.textLines.map((l) => ({ ...l })),
    };
  }

  pushHistory() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
  }

  private restore(s: Snapshot) {
    this.background = s.background;
    this.edits = new Map(s.edits);
    this.source = s.source;
    this.placement = s.placement;
    this.region = s.region;
    this.textLines = s.textLines;
    this.setPage(s.page.slice());
    if (this.source) this.requestConvert();
    else { this.converted = null; this.stats = null; }
  }

  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }

  undo() {
    const s = this.undoStack.pop();
    if (!s) return;
    this.redoStack.push(this.snapshot());
    this.restore(s);
    this.typingBurst = false;
    this.notify();
  }

  redo() {
    const s = this.redoStack.pop();
    if (!s) return;
    this.undoStack.push(this.snapshot());
    this.restore(s);
    this.typingBurst = false;
    this.notify();
  }

  // ---- cell editing primitives --------------------------------------------------------------------------
  /** Write a cell. With an image loaded it becomes a kept edit; otherwise it changes the page directly. */
  private writeCell(i: number, cell: EditCell) {
    if (this.source) this.edits.set(i, cell);
    else this.background[i] = cell.code;
    this.page[i] = cell.code;
  }

  /** Undo a hand edit (image loaded) or blank the cell (no image). */
  private clearCell(i: number) {
    if (this.source) {
      if (!this.edits.delete(i)) return false;
      this.page[i] = this.converted ? this.converted[i] : this.background[i];
      return true;
    }
    this.background[i] = SPACE;
    this.page[i] = SPACE;
    return true;
  }

  private commitCells(reconvert: boolean) {
    this.setPage(this.page);
    if (reconvert) this.scheduleConvert();
    this.notify();
  }

  /** Requirement that keeps a copied/edited printable cell looking the same wherever it ends up. */
  private requirementFor(code: number, a: CellAttr): EditCell {
    if (code < 0x20) return { code };
    return { code, mode: a.mosaicMode ? 'mosaic' : 'alpha', fg: a.fg };
  }

  clearEdits() {
    if (!this.source || !this.edits.size) return;
    this.pushHistory();
    this.edits.clear();
    this.compose();
    this.requestConvert();
    this.notify();
  }

  /** Start again from an empty page in a background colour (0 = black). */
  newPage(background = 0) {
    this.pushHistory();
    this.source = null;
    this.converted = null;
    this.edits.clear();
    this.textLines = [];
    this.stats = null;
    this.background = blankPage(background);
    this.compose();
    this.notify();
  }

  importPage(p: Uint8Array) {
    this.pushHistory();
    this.source = null;
    this.converted = null;
    this.edits.clear();
    this.textLines = [];
    this.stats = null;
    this.background = p.slice();
    this.compose();
    this.notify();
  }

  // ---- tools: pixels and fill ---------------------------------------------------------------------------
  private stroke: { erase: boolean; lastX: number; lastY: number; touched: boolean } | null = null;

  /** Can this cell be painted with mosaic pixels, and what are its current bits? */
  private paintable(r: number, c: number): { bits: number; fg: number } | null {
    if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return null;
    const a = this.attrs[r][c];
    if (a.hiddenByDH) return null;
    const code = this.page[r * COLS + c];
    if (this.source && (this.paintColour || a.mosaicMode)) {
      // With an image loaded the converter re-routes colour codes, so any cell can take pixels.
      const bits = a.mosaic ? codeToSextant(a.show) : 0;
      return { bits, fg: this.paintColour || (a.mosaicMode ? a.fg : 7) };
    }
    if (a.mosaicMode && code >= 0x20 && isMosaicGraphic(code)) return { bits: codeToSextant(code), fg: a.fg };
    return null;
  }

  private pixelAt(x: number, y: number): { r: number; c: number; X: number; Y: number } | null {
    if (x < 0 || y < 0 || x >= PAGE_W || y >= PAGE_H) return null;
    const c = Math.floor(x / 12), r = Math.floor(y / 20);
    const yy = y - r * 20;
    const sy = yy < 6 ? 0 : yy < 14 ? 1 : 2;
    const sx = x - c * 12 < 6 ? 0 : 1;
    return { r, c, X: c * 2 + sx, Y: r * 3 + sy };
  }

  private setPixel(X: number, Y: number, on: boolean): boolean {
    const r = Math.floor(Y / 3), c = X >> 1;
    const p = this.paintable(r, c);
    if (!p) return false;
    const bit = 1 << ((Y % 3) * 2 + (X & 1));
    const bits = on ? p.bits | bit : p.bits & ~bit;
    const i = r * COLS + c;
    const code = sextantToCode(bits);
    const needsLock = !!this.source;
    if (bits === p.bits && this.page[i] === code && !(this.paintColour && needsLock)) return true;
    this.writeCell(i, needsLock ? { code, mode: 'mosaic', fg: p.fg } : { code });
    this.attrs = decodePage(this.page);
    return true;
  }

  pixelDown(x: number, y: number, button: number) {
    const px = this.pixelAt(x, y);
    if (!px) return;
    const p = this.paintable(px.r, px.c);
    if (!p) {
      this.explainUnpaintable(px.r, px.c);
      return;
    }
    const isOn = !!(p.bits & (1 << ((px.Y % 3) * 2 + (px.X & 1))));
    this.pushHistory();
    this.stroke = { erase: button === 2 || (button === 0 && isOn && !this.paintColour), lastX: px.X, lastY: px.Y, touched: true };
    this.setPixel(px.X, px.Y, !this.stroke.erase);
    this.setPage(this.page);
  }

  pixelMove(x: number, y: number) {
    if (!this.stroke) return;
    const px = this.pixelAt(x, y);
    if (!px) return;
    // Bresenham between the last and current sextant so fast strokes don't leave gaps.
    let x0 = this.stroke.lastX, y0 = this.stroke.lastY;
    const x1 = px.X, y1 = px.Y;
    const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      this.setPixel(x0, y0, !this.stroke.erase);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
    this.stroke.lastX = x1;
    this.stroke.lastY = y1;
    this.setPage(this.page);
  }

  pixelUp() {
    if (!this.stroke) return;
    this.stroke = null;
    // Painting in a new colour needs the converter to place colour codes.
    this.commitCells(!!this.source && this.paintColour !== 0);
  }

  fillAt(x: number, y: number, button: number) {
    const px = this.pixelAt(x, y);
    if (!px) return;
    const p = this.paintable(px.r, px.c);
    if (!p) {
      this.explainUnpaintable(px.r, px.c);
      return;
    }
    const lit = (X: number, Y: number) => {
      const r = Math.floor(Y / 3), c = X >> 1;
      const a = this.attrs[r][c];
      return a.mosaic && !!(codeToSextant(a.show) & (1 << ((Y % 3) * 2 + (X & 1))));
    };
    const startLit = lit(px.X, px.Y);
    const target = button === 2 ? false : !startLit;
    if (button === 2 && !startLit) return;
    this.pushHistory();
    const seen = new Uint8Array(80 * 75);
    const stack = [px.X + px.Y * 80];
    const cells: [number, number][] = [];
    while (stack.length) {
      const k = stack.pop()!;
      if (seen[k]) continue;
      seen[k] = 1;
      const X = k % 80, Y = Math.floor(k / 80);
      if (lit(X, Y) !== startLit) continue;
      if (!this.paintable(Math.floor(Y / 3), X >> 1)) continue;
      cells.push([X, Y]);
      if (X > 0) stack.push(k - 1);
      if (X < 79) stack.push(k + 1);
      if (Y > 0) stack.push(k - 80);
      if (Y < 74) stack.push(k + 80);
    }
    for (const [X, Y] of cells) this.setPixel(X, Y, target);
    this.commitCells(!!this.source && this.paintColour !== 0);
  }

  private explainUnpaintable(r: number, c: number) {
    const code = this.page[r * COLS + c];
    if (code < 0x20) this.flash('That cell holds a control code. Pick another cell or use the Text tool to change it.');
    else if (!this.attrs[r][c].mosaicMode) this.flash('That cell is in text mode. Put a graphics colour code to its left first.');
    else this.flash('That cell holds a letter. Use the Text tool to change it.');
  }

  // ---- tools: text ---------------------------------------------------------------------------------------
  setCursor(r: number, c: number) {
    this.cursor = { r: Math.max(0, Math.min(ROWS - 1, r)), c: Math.max(0, Math.min(COLS - 1, c)) };
    this.typeStartCol = this.cursor.c;
    this.typingBurst = false;
    this.notify();
  }

  /** Put a control code (or character) at the cursor and advance. */
  insertCode(code: number) {
    const i = this.cursor.r * COLS + this.cursor.c;
    this.pushHistory();
    this.writeCell(i, { code });
    this.cursor.c = Math.min(COLS - 1, this.cursor.c + 1);
    this.typingBurst = false;
    this.commitCells(!!this.source);
  }

  /** Returns true if the key was handled. */
  textKey(e: KeyboardEvent): boolean {
    const { cursor } = this;
    const i = cursor.r * COLS + cursor.c;
    if (this.escPending) {
      this.escPending = false;
      const code = ESC_CODES[e.key];
      if (code !== undefined) {
        this.insertCode(code);
        return true;
      }
      if (e.key !== 'Escape') this.flash('No control code on that key.');
      this.renderStatus();
      return true;
    }
    switch (e.key) {
      case 'Escape':
        this.escPending = true;
        this.flash('Control code: press a key (see the list in the Edit panel).', 4000);
        return true;
      case 'ArrowLeft': this.moveCursor(0, -1); return true;
      case 'ArrowRight': this.moveCursor(0, 1); return true;
      case 'ArrowUp': this.moveCursor(-1, 0); return true;
      case 'ArrowDown': this.moveCursor(1, 0); return true;
      case 'Home': this.moveCursor(0, -COLS); return true;
      case 'End': this.moveCursor(0, COLS); return true;
      case 'Enter':
        this.cursor = { r: Math.min(ROWS - 1, cursor.r + 1), c: this.typeStartCol };
        this.typingBurst = false;
        this.notify();
        return true;
      case 'Backspace': {
        if (cursor.c === 0) return true;
        this.beginTyping();
        cursor.c--;
        this.clearCell(cursor.r * COLS + cursor.c);
        this.commitCells(!!this.source);
        return true;
      }
      case 'Delete':
        this.beginTyping();
        this.clearCell(i);
        this.commitCells(!!this.source);
        return true;
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const code = charToCode(e.key);
      if (code === null) {
        this.flash(`"${e.key}" isn't in the teletext character set.`);
        return true;
      }
      this.beginTyping();
      this.writeCell(i, this.source ? { code, mode: 'alpha', fg: this.textColour } : { code });
      if (cursor.c < COLS - 1) cursor.c++;
      this.commitCells(!!this.source);
      return true;
    }
    return false;
  }

  private beginTyping() {
    if (!this.typingBurst) {
      this.pushHistory();
      this.typingBurst = true;
    }
  }

  private moveCursor(dr: number, dc: number) {
    this.cursor = {
      r: Math.max(0, Math.min(ROWS - 1, this.cursor.r + dr)),
      c: Math.max(0, Math.min(COLS - 1, this.cursor.c + dc)),
    };
    if (dr) this.typeStartCol = this.cursor.c;
    this.typingBurst = false;
    this.notify();
  }

  // ---- tools: selection ---------------------------------------------------------------------------------
  copySelection(): boolean {
    if (!this.selection) return false;
    const s = normRect(this.selection);
    const w = s.c1 - s.c0 + 1, h = s.r1 - s.r0 + 1;
    const cells: EditCell[] = [];
    for (let r = s.r0; r <= s.r1; r++) {
      for (let c = s.c0; c <= s.c1; c++) {
        const code = this.page[r * COLS + c];
        cells.push(this.requirementFor(code, this.attrs[r][c]));
      }
    }
    this.clipboard = { w, h, cells };
    this.flash(`Copied ${w}×${h} cells.`);
    return true;
  }

  deleteSelection(): boolean {
    if (!this.selection) return false;
    const s = normRect(this.selection);
    this.pushHistory();
    let changed = false;
    for (let r = s.r0; r <= s.r1; r++) for (let c = s.c0; c <= s.c1; c++) changed = this.clearCell(r * COLS + c) || changed;
    if (this.source && !changed) this.flash('Only your own edits can be removed here: the image itself stays until you change the image area.');
    this.commitCells(!!this.source);
    return true;
  }

  cutSelection(): boolean {
    if (!this.copySelection()) return false;
    return this.deleteSelection();
  }

  paste(at?: { r: number; c: number }): boolean {
    const cb = this.clipboard;
    if (!cb) return false;
    const origin = at ?? (this.selection ? { r: normRect(this.selection).r0, c: normRect(this.selection).c0 } : this.cursor);
    this.pushHistory();
    for (let y = 0; y < cb.h; y++) {
      for (let x = 0; x < cb.w; x++) {
        const r = origin.r + y, c = origin.c + x;
        if (r < 0 || r >= ROWS || c < 0 || c >= COLS) continue;
        const cell = cb.cells[y * cb.w + x];
        this.writeCell(r * COLS + c, this.source ? cell : { code: cell.code });
      }
    }
    this.selection = { r0: origin.r, c0: origin.c, r1: Math.min(ROWS - 1, origin.r + cb.h - 1), c1: Math.min(COLS - 1, origin.c + cb.w - 1) };
    this.commitCells(!!this.source);
    return true;
  }

  /** Move the selected cells by (dr, dc). Without an image the old place is blanked; with one it reverts to the image. */
  moveSelection(dr: number, dc: number) {
    if (!this.selection || (!dr && !dc)) return;
    const s = normRect(this.selection);
    const w = s.c1 - s.c0 + 1, h = s.r1 - s.r0 + 1;
    const cells: EditCell[] = [];
    for (let r = s.r0; r <= s.r1; r++) for (let c = s.c0; c <= s.c1; c++) cells.push(this.requirementFor(this.page[r * COLS + c], this.attrs[r][c]));
    this.pushHistory();
    for (let r = s.r0; r <= s.r1; r++) for (let c = s.c0; c <= s.c1; c++) this.clearCell(r * COLS + c);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const r = s.r0 + dr + y, c = s.c0 + dc + x;
      if (r < 0 || r >= ROWS || c < 0 || c >= COLS) continue;
      const cell = cells[y * w + x];
      this.writeCell(r * COLS + c, this.source ? cell : { code: cell.code });
    }
    this.selection = { r0: s.r0 + dr, c0: s.c0 + dc, r1: s.r1 + dr, c1: s.c1 + dc };
    this.commitCells(!!this.source);
  }

  /** Cells of the current selection, for the move preview. */
  selectionCells(): { cells: Uint8Array; w: number; h: number } | null {
    if (!this.selection) return null;
    const s = normRect(this.selection);
    const w = s.c1 - s.c0 + 1, h = s.r1 - s.r0 + 1;
    const cells = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) cells[y * w + x] = this.page[(s.r0 + y) * COLS + s.c0 + x];
    return { cells, w, h };
  }

  // ---- tool / tab state ------------------------------------------------------------------------------
  setTab(t: Tab) {
    this.tab = t;
    if (t === 'source' && this.tool !== 'place' && this.tool !== 'region') this.tool = 'place';
    if (t === 'edit' && (this.tool === 'place' || this.tool === 'region')) this.tool = 'pixel';
    this.notify();
  }

  setTool(t: Tool) {
    this.tool = t;
    if (t !== 'select') this.selection = null;
    this.notify();
  }

  // ---- overlays and status ----------------------------------------------------------------------------
  updateOverlays(ghostAlpha?: number) {
    const o = this.view.overlays;
    o.region = this.tab === 'source' || this.tool === 'region' || this.tool === 'place' ? this.region : null;
    o.selection = this.tool === 'select' ? this.selection : null;
    o.cursor = this.tool === 'text' ? this.cursor : null;
    o.edits = this.showEdits && this.source ? this.edits.keys() : null;
    const alpha = ghostAlpha ?? (this.compare ? 1 : 0);
    if (this.source && alpha > 0) {
      this.drawRaster(this.ghostCanvas);
      o.ghost = { image: this.ghostCanvas, alpha };
    } else {
      o.ghost = null;
    }
    this.view.draw();
  }

  setHover(cell: { r: number; c: number } | null) {
    this.hover = cell;
    this.renderStatus();
  }

  flash(msg: string, ms = 3500) {
    this.statusMessage = msg;
    if (this.statusTimer !== null) window.clearTimeout(this.statusTimer);
    this.statusTimer = window.setTimeout(() => {
      this.statusMessage = '';
      this.renderStatus();
    }, ms);
    this.renderStatus();
  }

  renderStatus() {
    const el = this.statusEl;
    if (this.statusMessage) {
      el.textContent = this.statusMessage;
      return;
    }
    if (this.hover) {
      const { r, c } = this.hover;
      const a = this.attrs[r][c];
      const code = this.page[r * COLS + c];
      const names = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
      let what: string;
      if (code < 0x20) what = codeName(code);
      else if (a.mosaicMode && isMosaicGraphic(code)) what = 'mosaic';
      else what = a.mosaicMode ? `letter "${String.fromCharCode(code)}" in graphics mode` : `text "${String.fromCharCode(code)}"`;
      el.innerHTML = '';
      const parts = [`Row ${r}, col ${c}`, what, `${names[a.fg]} on ${names[a.bg]}`, `0x${code.toString(16).padStart(2, '0').toUpperCase()}`];
      if (this.edits.has(r * COLS + c)) parts.push('your edit');
      el.textContent = parts.join('   ');
      return;
    }
    el.textContent = this.converting ? 'Converting…' : this.source ? 'Ready' : 'Load an image to start, or draw on the page.';
  }
}

function codeName(code: number): string {
  const names: Record<number, string> = {
    0x08: 'flash', 0x09: 'steady', 0x0a: 'end box', 0x0b: 'start box', 0x0c: 'normal height', 0x0d: 'double height',
    0x18: 'conceal', 0x19: 'contiguous mosaics', 0x1a: 'separated mosaics', 0x1b: 'escape', 0x1c: 'black background',
    0x1d: 'new background', 0x1e: 'hold mosaics', 0x1f: 'release mosaics',
  };
  const colours = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  if (code >= 0x01 && code <= 0x07) return `code: text ${colours[code]}`;
  if (code >= 0x11 && code <= 0x17) return `code: graphics ${colours[code & 7]}`;
  return `code: ${names[code] ?? 'unused'}`;
}

const KIND_NAMES: Record<ImageKind, string> = { photo: 'a photo', flat: 'flat art', pixel: 'pixel art' };

/** Guess what kind of picture this is from its colours (and, for pixel art, its blockiness), and its border colour. */
function classifyBitmap(bitmap: ImageBitmap): Classification {
  const W = bitmap.width, H = bitmap.height;
  const grab = (w: number, h: number, sx: number, sy: number, sw: number, sh: number) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.imageSmoothingEnabled = false; // no new in-between colours
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  };
  const k = Math.min(1, 200 / Math.max(W, H));
  const overview = grab(Math.max(1, Math.round(W * k)), Math.max(1, Math.round(H * k)), 0, 0, W, H);
  const cw = Math.min(512, W), ch = Math.min(512, H);
  const detail = grab(cw, ch, (W - cw) >> 1, (H - ch) >> 1, cw, ch);
  return classifyImage(overview, detail, W, H);
}
