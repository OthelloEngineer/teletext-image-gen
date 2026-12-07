/// <reference lib="webworker" />
import { buildTarget, type TargetOptions } from './target';
import { convertImage, type ConvertOptions } from './convert';

export interface ConvertRequest {
  id: number;
  raster: Uint8ClampedArray;
  target: TargetOptions;
  convert: ConvertOptions;
}

export interface ConvertResponse {
  id: number;
  page: Uint8Array;
  error: number;
  ms: number;
}

self.onmessage = (ev: MessageEvent<ConvertRequest>) => {
  const { id, raster, target, convert } = ev.data;
  const t0 = performance.now();
  const t = buildTarget(raster, target);
  const res = convertImage(t, convert);
  const msg: ConvertResponse = { id, page: res.page, error: res.error, ms: performance.now() - t0 };
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(msg, [res.page.buffer]);
};
