// Node harness: convert an image file and write a PNG preview (source | teletext) for inspection.
// Usage: npx tsx scripts/try-convert.ts <image> <out.png> [dither=floyd] [hold=1] [fit=fit] [sampling=smooth] [sat=1.2]
import sharp from 'sharp';
import { PAGE_H, PAGE_W } from '../src/teletext/constants';
import { renderPage } from '../src/teletext/render';
import { buildTarget } from '../src/convert/target';
import { convertImage, type DitherMode } from '../src/convert/convert';
import { fitPlacement, logicalDrawRect } from '../src/convert/placement';
import { encodeHash } from '../src/teletext/formats';

const [, , input, output, ...rest] = process.argv;
const args = Object.fromEntries(rest.map((a) => a.split('=')));
const dither = (args.dither ?? 'floyd') as DitherMode;
const aspect = 1.2;
const region = { col: 0, row: Number(args.row0 ?? 1), cols: 40, rows: 25 - Number(args.row0 ?? 1) };

const img = sharp(input).ensureAlpha();
const meta = await img.metadata();
const p = fitPlacement(meta.width!, meta.height!, region, aspect, (args.fit ?? 'fit') as 'fit' | 'fill');
const d = logicalDrawRect(meta.width!, meta.height!, p, aspect);
const w = Math.max(1, Math.round(d.w)), h = Math.max(1, Math.round(d.h));
const scaled = await sharp(input).ensureAlpha().resize(w, h, { fit: 'fill', kernel: args.sampling === 'sharp' ? 'nearest' : 'lanczos3' }).raw().toBuffer();
// composite into the 480x500 logical raster (manual, to allow negative offsets)
const raster = new Uint8ClampedArray(PAGE_W * PAGE_H * 4);
const ox = Math.round(d.x), oy = Math.round(d.y);
for (let y = 0; y < h; y++) {
  const py = y + oy;
  if (py < 0 || py >= PAGE_H) continue;
  for (let x = 0; x < w; x++) {
    const px = x + ox;
    if (px < 0 || px >= PAGE_W) continue;
    const si = (y * w + x) * 4, di = (py * PAGE_W + px) * 4;
    raster[di] = scaled[si]; raster[di + 1] = scaled[si + 1]; raster[di + 2] = scaled[si + 2]; raster[di + 3] = scaled[si + 3];
  }
}

const t0 = performance.now();
const target = buildTarget(raster, {
  sampling: (args.sampling ?? 'smooth') as 'smooth' | 'crisp' | 'sharp', sharpen: Number(args.sharp ?? 0), autoLevels: (args.auto ?? '0') === '1',
  matte: (args.matte ?? '0,0,0').split(',').map(Number) as [number, number, number], lineWeight: Number(args.line ?? 0),
  brightness: Number(args.bri ?? 0), contrast: Number(args.con ?? 0), saturation: Number(args.sat ?? 1.2), gamma: Number(args.gamma ?? 1),
});
const t1 = performance.now();
const res = convertImage(target, {
  region, dither, ditherStrength: Number(args.strength ?? 1), allowHold: (args.hold ?? '1') === '1', colours: 0xff,
  lightnessWeight: Number(args.lw ?? 1), chromaWeight: Number(args.cw ?? 2), ditherNoise: Number(args.noise ?? 0.15), chromaDiffusion: Number(args.cd ?? 0.5), ditherGamma: Number(args.dg ?? 2.2),
});
const t2 = performance.now();
console.log(`target ${(t1 - t0).toFixed(0)}ms, convert ${(t2 - t1).toFixed(0)}ms, error ${res.error.toFixed(2)}`);

const out = new Uint8ClampedArray(PAGE_W * PAGE_H * 4);
renderPage(res.page, out);
const ttW = Math.round(PAGE_W * aspect);
const tt = await sharp(Buffer.from(out.buffer), { raw: { width: PAGE_W, height: PAGE_H, channels: 4 } })
  .resize(ttW, PAGE_H, { kernel: 'nearest', fit: 'fill' }).png().toBuffer();
const src = await sharp(Buffer.from(raster.buffer), { raw: { width: PAGE_W, height: PAGE_H, channels: 4 } })
  .resize(ttW, PAGE_H, { fit: 'fill' }).flatten({ background: '#' + (args.matte ?? '0,0,0').split(',').map((v: string) => Number(v).toString(16).padStart(2, '0')).join('') }).png().toBuffer();
await sharp({ create: { width: ttW * 2 + 10, height: PAGE_H, channels: 4, background: '#333' } })
  .composite([{ input: src, left: 0, top: 0 }, { input: tt, left: ttW + 10, top: 0 }])
  .png().toFile(output);
if (args.hash) console.log('https://zxnet.co.uk/teletext/editor/#' + encodeHash(res.page));
// count code usage
let codes = 0, holds = 0;
for (const v of res.page) { if (v < 0x20) codes++; if (v === 0x1e) holds++; }
console.log(`control cells: ${codes}, hold codes: ${holds}`);
