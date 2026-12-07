import type { DitherMode } from '../convert/convert';
import type { Sampling } from '../convert/target';

export type PresetId = 'photo' | 'flat' | 'pixel';

export interface Settings {
  preset: PresetId | 'custom';
  dither: DitherMode;
  ditherStrength: number;
  sampling: Sampling;
  brightness: number;
  contrast: number;
  saturation: number;
  gamma: number;
  sharpen: number;
  autoLevels: boolean;
  /** Crisp sampling: 0..1, how strongly thin lines and small details win over the background colour. */
  lineWeight: number;
  /** Bit mask of colours the converter may use (bit i = colour i). */
  colours: number;
  allowHold: boolean;
  chromaWeight: number;
  ditherNoise: number;
  ditherGamma: number;
  /** Colour index shown where the image doesn't reach. */
  matte: number;
}

const BASE: Settings = {
  preset: 'photo',
  dither: 'floyd',
  ditherStrength: 1,
  sampling: 'smooth',
  brightness: 0,
  contrast: 0,
  saturation: 1.4,
  gamma: 1,
  sharpen: 0.4,
  autoLevels: true,
  lineWeight: 0.4,
  colours: 0xff,
  allowHold: true,
  chromaWeight: 2,
  ditherNoise: 0.15,
  ditherGamma: 2.2,
  matte: 0,
};

export const PRESETS: Record<PresetId, { label: string; hint: string; settings: Partial<Settings> }> = {
  photo: {
    label: 'Photo',
    hint: 'Dithers to suggest in-between shades. Auto levels and sharpening bring out faces and edges.',
    settings: { dither: 'floyd', ditherStrength: 1, sampling: 'smooth', brightness: 0, contrast: 0, saturation: 1.4, gamma: 1, sharpen: 0.4, autoLevels: true },
  },
  flat: {
    label: 'Logo & flat art',
    hint: 'Logos, cartoons, posters and screenshots: solid colours, clean edges and thin lines kept. Lettering it can read is redrawn crisply, as teletext text or mosaic letters.',
    settings: { dither: 'none', sampling: 'crisp', brightness: 0, contrast: 0, saturation: 1.8, gamma: 1, sharpen: 0, autoLevels: false, lineWeight: 0.4 },
  },
  pixel: {
    label: 'Pixel art',
    hint: 'Samples one source pixel per mosaic pixel. Size the image so each art pixel covers one mosaic pixel.',
    settings: { dither: 'none', sampling: 'sharp', brightness: 0, contrast: 0, saturation: 1, gamma: 1, sharpen: 0, autoLevels: false },
  },
};

export function defaultSettings(): Settings {
  return { ...BASE };
}

export function presetSettings(id: PresetId, current: Settings): Settings {
  return { ...current, ...PRESETS[id].settings, preset: id };
}

const KEY = 'teletext-transposer:settings';

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const s: Settings = { ...BASE, ...JSON.parse(raw) };
      if ((s.preset as string) === 'text') s.preset = 'flat'; // merged into "Logo & flat art"
      return s;
    }
  } catch {
    /* ignore */
  }
  return defaultSettings();
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}
