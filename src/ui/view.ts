import { CODE_MNEMONIC, COLS, PAGE_H, PAGE_W, ROWS } from '../teletext/constants';
import type { CellAttr } from '../teletext/decode';
import { pageHasFlash, renderPage } from '../teletext/render';
import type { Region } from '../convert/convert';

export interface CellRect { r0: number; c0: number; r1: number; c1: number }

export interface Overlays {
  grid: boolean;
  codes: boolean;
  reveal: boolean;
  region: Region | null;
  selection: CellRect | null;
  cursor: { r: number; c: number } | null;
  edits: Iterable<number> | null;
  /** Source image drawn over the page (logical 480x500 raster). */
  ghost: { image: CanvasImageSource; alpha: number } | null;
  /** Cells being dragged (move preview). */
  floating: { cells: Uint8Array; w: number; h: number; r: number; c: number } | null;
}

/** Draws the page on a canvas at TV aspect, plus the editor overlays. */
export class PageView {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private pageCanvas = document.createElement('canvas');
  private pageCtx: CanvasRenderingContext2D;
  private imageData: ImageData;
  private page: Uint8Array = new Uint8Array(ROWS * COLS).fill(0x20);
  attrs: CellAttr[][] = [];
  aspect = 1.2;
  private dispW = PAGE_W;
  private dispH = PAGE_H;
  private flashOn = true;
  private flashTimer: number | null = null;
  private cursorOn = true;
  overlays: Overlays = {
    grid: false, codes: false, reveal: false, region: null, selection: null, cursor: null, edits: null, ghost: null, floating: null,
  };

  constructor(canvas: HTMLCanvasElement, private wrap: HTMLElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.pageCanvas.width = PAGE_W;
    this.pageCanvas.height = PAGE_H;
    this.pageCtx = this.pageCanvas.getContext('2d')!;
    this.imageData = this.pageCtx.createImageData(PAGE_W, PAGE_H);
    new ResizeObserver(() => this.resize()).observe(wrap);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced) {
      window.setInterval(() => {
        this.cursorOn = !this.cursorOn;
        if (this.overlays.cursor) this.draw();
      }, 530);
    }
  }

  setPage(page: Uint8Array) {
    this.page = page;
    this.renderPageImage();
    const flashing = pageHasFlash(this.attrs);
    if (flashing && this.flashTimer === null) {
      this.flashTimer = window.setInterval(() => {
        this.flashOn = !this.flashOn;
        this.renderPageImage();
        this.draw();
      }, 500);
    } else if (!flashing && this.flashTimer !== null) {
      window.clearInterval(this.flashTimer);
      this.flashTimer = null;
      this.flashOn = true;
    }
    this.draw();
  }

  /** Re-render without changing the page (e.g. after toggling reveal). */
  refresh() {
    this.renderPageImage();
    this.draw();
  }

  private renderPageImage() {
    this.attrs = renderPage(this.page, this.imageData.data, { reveal: this.overlays.reveal, flashOn: this.flashOn });
    if (this.overlays.floating) {
      // Paint the floating selection by rendering a temporary page.
      const f = this.overlays.floating;
      const tmp = this.page.slice();
      for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
        const r = f.r + y, c = f.c + x;
        if (r >= 0 && r < ROWS && c >= 0 && c < COLS) tmp[r * COLS + c] = f.cells[y * f.w + x];
      }
      renderPage(tmp, this.imageData.data, { reveal: this.overlays.reveal, flashOn: this.flashOn });
    }
    this.pageCtx.putImageData(this.imageData, 0, 0);
  }

  setAspect(a: number) {
    this.aspect = a;
    this.resize();
  }

  resize() {
    const cs = getComputedStyle(this.wrap);
    const availW = this.wrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = this.wrap.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const naturalW = PAGE_W * this.aspect;
    const k = Math.max(0.25, Math.min(availW / naturalW, availH / PAGE_H));
    this.dispW = Math.floor(naturalW * k);
    this.dispH = Math.floor(PAGE_H * k);
    const dpr = window.devicePixelRatio || 1;
    this.canvas.style.width = `${this.dispW}px`;
    this.canvas.style.height = `${this.dispH}px`;
    this.canvas.width = Math.round(this.dispW * dpr);
    this.canvas.height = Math.round(this.dispH * dpr);
    this.draw();
  }

  /** Pointer position -> logical page pixel coordinates (0..480, 0..500). */
  clientToLogical(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) / rect.width) * PAGE_W,
      y: ((clientY - rect.top) / rect.height) * PAGE_H,
    };
  }

  /** Display pixels (CSS px on screen) per logical vertical pixel – for converting drags. */
  get scale(): number {
    return this.dispH / PAGE_H;
  }

  draw() {
    const { ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, this.dispW, this.dispH);
    ctx.drawImage(this.pageCanvas, 0, 0, this.dispW, this.dispH);
    const cw = this.dispW / COLS, ch = this.dispH / ROWS;
    const o = this.overlays;

    if (o.ghost) {
      ctx.globalAlpha = o.ghost.alpha;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(o.ghost.image, 0, 0, this.dispW, this.dispH);
      ctx.imageSmoothingEnabled = false;
      ctx.globalAlpha = 1;
    }

    if (o.grid) {
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let c = 1; c < COLS; c++) { const x = Math.round(c * cw) + 0.5; ctx.moveTo(x, 0); ctx.lineTo(x, this.dispH); }
      for (let r = 1; r < ROWS; r++) { const y = Math.round(r * ch) + 0.5; ctx.moveTo(0, y); ctx.lineTo(this.dispW, y); }
      ctx.stroke();
    }

    if (o.edits) {
      ctx.fillStyle = '#ff00ff';
      const s = Math.max(3, cw * 0.22);
      for (const i of o.edits) {
        const r = Math.floor(i / COLS), c = i % COLS;
        ctx.beginPath();
        ctx.moveTo(c * cw, r * ch);
        ctx.lineTo(c * cw + s, r * ch);
        ctx.lineTo(c * cw, r * ch + s);
        ctx.fill();
      }
    }

    if (o.codes) {
      const size = Math.max(7, Math.floor(ch * 0.5));
      ctx.font = `${size}px Bedstead, monospace`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const code = this.page[r * COLS + c];
          if (code >= 0x20) continue;
          const x = c * cw, y = r * ch;
          const lab = codeLabel(code);
          ctx.fillStyle = lab.bg;
          ctx.fillRect(x + 1, y + ch * 0.22, cw - 2, ch * 0.56);
          ctx.fillStyle = lab.ink;
          ctx.fillText(CODE_MNEMONIC[code], x + cw / 2, y + ch / 2 + 1, cw - 2);
        }
      }
    }

    if (o.region) {
      const rg = o.region;
      ctx.save();
      ctx.strokeStyle = '#ffff00';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(rg.col * cw + 1, rg.row * ch + 1, rg.cols * cw - 2, rg.rows * ch - 2);
      ctx.restore();
    }

    if (o.selection) {
      const s = normRect(o.selection);
      ctx.save();
      ctx.fillStyle = 'rgba(0,255,255,0.18)';
      ctx.fillRect(s.c0 * cw, s.r0 * ch, (s.c1 - s.c0 + 1) * cw, (s.r1 - s.r0 + 1) * ch);
      ctx.strokeStyle = '#00ffff';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(s.c0 * cw + 1, s.r0 * ch + 1, (s.c1 - s.c0 + 1) * cw - 2, (s.r1 - s.r0 + 1) * ch - 2);
      ctx.restore();
    }

    if (o.cursor && this.cursorOn) {
      const { r, c } = o.cursor;
      ctx.save();
      ctx.strokeStyle = '#ffff00';
      ctx.lineWidth = 2;
      ctx.strokeRect(c * cw + 1, r * ch + 1, cw - 2, ch - 2);
      ctx.fillStyle = '#ffff00';
      ctx.fillRect(c * cw + 2, r * ch + ch - 5, cw - 4, 3);
      ctx.restore();
    }
  }

  /** Render the page to a PNG data blob, stretched to TV aspect (or raw logical pixels). */
  async exportPng(scale: number, tvAspect: boolean): Promise<Blob> {
    const w = Math.round(PAGE_W * (tvAspect ? this.aspect : 1) * scale);
    const h = PAGE_H * scale;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const cx = c.getContext('2d')!;
    cx.imageSmoothingEnabled = false;
    const data = new ImageData(PAGE_W, PAGE_H);
    renderPage(this.page, data.data, { reveal: false, flashOn: true });
    const tmp = document.createElement('canvas');
    tmp.width = PAGE_W; tmp.height = PAGE_H;
    tmp.getContext('2d')!.putImageData(data, 0, 0);
    cx.drawImage(tmp, 0, 0, w, h);
    return new Promise((res) => c.toBlob((b) => res(b!), 'image/png'));
  }
}

export function normRect(s: CellRect): CellRect {
  return { r0: Math.min(s.r0, s.r1), c0: Math.min(s.c0, s.c1), r1: Math.max(s.r0, s.r1), c1: Math.max(s.c0, s.c1) };
}

const LABEL_BG = ['#000000', '#ff0000', '#00ff00', '#ffff00', '#0000ff', '#ff00ff', '#00ffff', '#ffffff'];
const LABEL_INK = ['#ffffff', '#ffffff', '#0000ff', '#0000ff', '#ffffff', '#ffffff', '#0000ff', '#0000ff'];

/** Label colours for a control code: colour codes are shown in their own colour. */
function codeLabel(code: number): { bg: string; ink: string } {
  const isColour = (code >= 0x01 && code <= 0x07) || (code >= 0x11 && code <= 0x17);
  const k = isColour ? code & 7 : 0;
  return { bg: LABEL_BG[k], ink: LABEL_INK[k] };
}

