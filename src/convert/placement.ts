import { CELL_H, CELL_W } from '../teletext/constants';
import type { Region } from './convert';

/**
 * Where the source image sits on the page. Coordinates are in *display* pixels: the page is
 * 480 logical pixels wide but shown `aspect` times wider (1.2 on a 4:3 TV, as zxnet renders it).
 */
export interface Placement {
  /** Top-left of the image in display pixels relative to the page's top-left. */
  x: number;
  y: number;
  /** Display pixels per source pixel. */
  scale: number;
}

export type FitMode = 'fit' | 'fill';

export function regionDisplayRect(region: Region, aspect: number) {
  return {
    x: region.col * CELL_W * aspect,
    y: region.row * CELL_H,
    w: region.cols * CELL_W * aspect,
    h: region.rows * CELL_H,
  };
}

export function fitPlacement(imgW: number, imgH: number, region: Region, aspect: number, mode: FitMode): Placement {
  const r = regionDisplayRect(region, aspect);
  const sx = r.w / imgW, sy = r.h / imgH;
  const scale = mode === 'fit' ? Math.min(sx, sy) : Math.max(sx, sy);
  return { scale, x: r.x + (r.w - imgW * scale) / 2, y: r.y + (r.h - imgH * scale) / 2 };
}

/** Destination rectangle (logical page pixels) for drawing the source image. */
export function logicalDrawRect(imgW: number, imgH: number, p: Placement, aspect: number) {
  return { x: p.x / aspect, y: p.y, w: (imgW * p.scale) / aspect, h: imgH * p.scale };
}
