import type { App, Tab, Tool } from '../app/app';
import { ESC_HELP, REGION_PRESETS } from '../app/app';
import { PRESETS, type PresetId, type Settings } from '../app/settings';
import { COLOUR_NAMES, PALETTE_RGB } from '../teletext/constants';
import { decodeHash, editTfUrl, fromBin, fromTTI, toBin, toTTI, zxnetUrl } from '../teletext/formats';
import type { DitherMode } from '../convert/convert';
import type { Sampling } from '../convert/target';
import type { TextSize } from '../ocr/ocr';
import { button, h, nextId } from './dom';

const CSS_COLOURS = PALETTE_RGB.map(([r, g, b]) => `rgb(${r},${g},${b})`);
const TAB_COLOUR: Record<Tab, string> = { source: 'var(--r)', convert: 'var(--g)', edit: 'var(--y)', export: 'var(--c)' };

export function buildUI(app: App, panel: HTMLElement, toolbar: HTMLElement) {
  const updaters: (() => void)[] = [];
  const bind = (fn: () => void) => {
    updaters.push(fn);
    fn();
  };
  app.onChange(() => updaters.forEach((f) => f()));

  // ---- helpers -----------------------------------------------------------------------------------------
  const title = (text: string) => h('h2', { class: 'title' }, h('span', { text }));
  const section = (heading: string | null, ...children: (Node | null | false)[]) =>
    h('section', { class: 'section' }, heading ? h('h3', { text: heading }) : null, ...children);
  const hint = (text: string, cls = '') => h('p', { class: `hint ${cls}`.trim(), text });

  function seg<T extends string>(options: { value: T; label: string; title?: string }[], get: () => T, set: (v: T) => void, label: string) {
    const wrap = h('div', { class: 'seg', attrs: { role: 'group', 'aria-label': label } });
    for (const o of options) {
      const b = button(o.label, () => set(o.value), { title: o.title, pressed: false });
      wrap.append(b);
      bind(() => b.setAttribute('aria-pressed', String(get() === o.value)));
    }
    return wrap;
  }

  function slider(label: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, fmt = (v: number) => v.toFixed(2)) {
    const id = nextId('sl');
    const input = h('input', { type: 'range', id, min: String(min), max: String(max), step: String(step) });
    const out = h('output', { attrs: { for: id } });
    input.addEventListener('input', () => {
      out.textContent = fmt(Number(input.value));
      set(Number(input.value));
    });
    bind(() => {
      if (document.activeElement !== input) input.value = String(get());
      out.textContent = fmt(get());
    });
    return h('div', { class: 'slider' }, h('label', { attrs: { for: id }, text: label }), input, out);
  }

  function check(label: string, get: () => boolean, set: (v: boolean) => void, disabled?: () => boolean) {
    const input = h('input', { type: 'checkbox' });
    input.addEventListener('change', () => set(input.checked));
    const lab = h('label', { class: 'check' }, input, h('span', { text: label }));
    bind(() => {
      input.checked = get();
      if (disabled) {
        input.disabled = disabled();
        lab.style.opacity = input.disabled ? '0.4' : '';
      }
    });
    return lab;
  }

  /** Single-choice colour swatches. `extra` adds a leading non-colour choice (value 0). */
  function swatchPicker(label: string, colours: number[], get: () => number, set: (v: number) => void, extra?: string) {
    const wrap = h('div', { class: 'swatches', attrs: { role: 'radiogroup', 'aria-label': label } });
    if (extra) {
      const b = button(extra, () => set(0), { pressed: false });
      wrap.append(b);
      bind(() => b.setAttribute('aria-pressed', String(get() === 0)));
    }
    for (const c of colours) {
      const b = h('button', {
        class: 'swatch', type: 'button', title: COLOUR_NAMES[c],
        attrs: { role: 'radio', 'aria-label': COLOUR_NAMES[c] },
        style: { background: CSS_COLOURS[c], outline: c === 0 ? '1px solid var(--w)' : '' },
        on: { click: () => set(c) },
      });
      wrap.append(b);
      bind(() => b.setAttribute('aria-checked', String(get() === c)));
    }
    return wrap;
  }

  const set = (patch: Partial<Settings>) => app.updateSettings(patch);

  // ---- SOURCE ------------------------------------------------------------------------------------------
  const fileInput = h('input', { type: 'file', accept: 'image/*', class: 'sr-only', attrs: { tabindex: -1 } });
  fileInput.addEventListener('change', () => {
    const f = fileInput.files?.[0];
    if (f) void app.loadImage(f, f.name);
    fileInput.value = '';
  });
  const drop = h('div', { class: 'dropzone', attrs: { role: 'button', tabindex: 0 } },
    'Drop an image here, paste one, or ', h('strong', { text: 'choose a file' }), '.');
  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });

  const thumbImg = h('img', { alt: '' });
  const thumbText = h('div');
  const thumb = h('div', { class: 'thumb' }, thumbImg, thumbText);
  bind(() => {
    thumb.hidden = !app.source;
    if (app.source) {
      if (thumbImg.src !== app.source.thumbUrl) thumbImg.src = app.source.thumbUrl;
      thumbText.replaceChildren(
        h('div', { text: truncate(app.source.name, 20) }),
        h('div', { class: 'note', text: `${app.source.width}×${app.source.height}` }),
      );
    }
  });

  const regionSeg = h('div', { class: 'seg', attrs: { role: 'group', 'aria-label': 'Image area' } });
  for (const p of REGION_PRESETS) {
    const b = button(p.label, () => app.setRegion(p.region), { pressed: false });
    regionSeg.append(b);
    bind(() => b.setAttribute('aria-pressed', String(sameRegion(app.region, p.region))));
  }
  const drawRegion = button('Draw your own', () => app.setTool('region'), { pressed: false });
  regionSeg.append(drawRegion);
  bind(() => drawRegion.setAttribute('aria-pressed', String(app.tool === 'region' || !REGION_PRESETS.some((p) => sameRegion(p.region, app.region)))));
  const regionText = h('p', { class: 'hint dim' });
  bind(() => (regionText.textContent = `Columns ${app.region.col}–${app.region.col + app.region.cols - 1}, rows ${app.region.row}–${app.region.row + app.region.rows - 1}. Row 0 is the page header on a real TV.`));

  const zoomSlider = slider('Zoom', -2, 2, 0.01, () => Math.log2(app.zoom), (v) => app.setZoom(2 ** v), (v) => `${Math.round(2 ** v * 100)}%`);
  const fitRow = h('div', { class: 'row' },
    button('Fit', () => app.fit('fit'), { title: 'Show the whole image inside the area' }),
    button('Fill', () => app.fit('fill'), { title: 'Cover the whole area, cropping the image' }),
  );

  const sourceBody = h('div', { class: 'panel-body', attrs: { 'data-tab': 'source' } },
    title('Source image'),
    drop, fileInput, thumb,
    section('Image area', regionSeg, regionText),
    section('Placement', fitRow, zoomSlider, hint('Drag the image on the page to move it. Scroll over it to zoom.', 'dim')),
    section('Screen shape',
      seg([
        { value: '1.2', label: '4:3 TV', title: 'Cells are 1.2× wider than tall pixels, as on a TV and in the zxnet editor' },
        { value: '1', label: 'Square pixels', title: 'As edit.tf displays pages' },
      ], () => String(app.aspect), (v) => app.setAspect(Number(v)), 'Screen shape'),
      hint('Match the screen your page will be seen on, so circles stay round.', 'dim'),
    ),
    section('Outside the image', swatchPicker('Background outside the image', [0, 1, 2, 3, 4, 5, 6, 7], () => app.settings.matte, (v) => set({ matte: v })),
      hint('Colour used where the image doesn’t reach the edges of the area.', 'dim')),
  );
  const sourceActions = section('When you’re done',
    h('div', { class: 'row' },
      button('Merge into page', () => app.mergeImage(), { title: 'Make the converted image ordinary page content, so you can add another image' }),
      button('Remove image', () => app.removeImage(), { cls: 'danger' }),
    ),
    hint('Merge keeps the converted image as plain page content, so you can place another image next to it.', 'dim'),
  );
  sourceBody.append(sourceActions);
  bind(() => {
    const has = !!app.source;
    for (const el of sourceBody.querySelectorAll<HTMLButtonElement | HTMLInputElement>('.section button, .section input')) {
      if (el.closest('[aria-label="Background outside the image"]')) continue;
      if (el.closest('.seg[aria-label="Image area"]') || el.closest('.seg[aria-label="Screen shape"]')) continue;
      el.disabled = !has;
    }
  });

  // ---- CONVERT -----------------------------------------------------------------------------------------
  const presetHint = h('p', { class: 'hint dim' });
  bind(() => (presetHint.textContent = app.settings.preset === 'custom' ? 'Custom settings. Pick a type to start over from its defaults.' : PRESETS[app.settings.preset].hint));

  const strength = slider('Strength', 0, 1, 0.05, () => app.settings.ditherStrength, (v) => set({ ditherStrength: v }), (v) => `${Math.round(v * 100)}%`);
  bind(() => strength.querySelector('input')!.toggleAttribute('disabled', app.settings.dither === 'none'));

  const lineWeight = h('div', {},
    slider('Line weight', 0, 1, 0.05, () => app.settings.lineWeight, (v) => set({ lineWeight: v })),
    hint('Higher keeps thin lines and small details from disappearing, and makes them bolder.', 'dim'));
  bind(() => (lineWeight.hidden = app.settings.sampling !== 'crisp'));

  const colourToggles = h('div', { class: 'swatches', attrs: { role: 'group', 'aria-label': 'Colours to use' } });
  for (let c = 1; c < 8; c++) {
    const b = h('button', {
      class: 'swatch toggle', type: 'button', title: COLOUR_NAMES[c],
      attrs: { 'aria-label': COLOUR_NAMES[c] },
      style: { background: CSS_COLOURS[c] },
      on: {
        click: () => {
          const mask = app.settings.colours ^ (1 << c);
          if (!(mask & 0xfe)) return app.flash('Keep at least one colour.');
          set({ colours: mask });
        },
      },
    });
    colourToggles.append(b);
    bind(() => b.setAttribute('aria-pressed', String(!!(app.settings.colours & (1 << c)))));
  }

  const ocrButton = button('Find text in the image', () => void app.runOcr(), { cls: 'primary' });
  const ocrStatus = h('p', { class: 'hint' });
  const ocrList = h('div', { class: 'list' });
  // The list is rebuilt only when lines come or go; edits update the existing controls, so typing in a
  // line's text box keeps focus.
  let renderedIds = '';
  const lineUpdaters: (() => void)[] = [];
  bind(() => {
    ocrButton.disabled = !app.source || app.ocrBusy;
    ocrButton.textContent = app.textLines.length ? 'Look for text again' : 'Find text in the image';
    ocrStatus.textContent = app.ocrStatus;
    ocrStatus.hidden = !app.ocrStatus;
    const ids = app.textLines.map((l) => l.id).join(',');
    if (ids !== renderedIds) {
      renderedIds = ids;
      lineUpdaters.length = 0;
      ocrList.replaceChildren(...app.textLines.map((l0) => {
        const line = () => app.textLines.find((l) => l.id === l0.id) ?? l0;
        const cb = h('input', { type: 'checkbox', attrs: { 'aria-label': `Use “${l0.text}”` } });
        cb.addEventListener('change', () => app.updateTextLine(l0.id, { enabled: cb.checked }));
        const txt = h('input', { type: 'text', value: l0.text, attrs: { 'aria-label': 'Text' } });
        txt.addEventListener('input', () => app.updateTextLine(l0.id, { text: txt.value }));
        const col = h('select', { attrs: { 'aria-label': 'Colour' } },
          ...[0, 1, 2, 3, 4, 5, 6, 7].map((c) => h('option', { value: String(c), text: COLOUR_NAMES[c] })));
        col.addEventListener('change', () => app.updateTextLine(l0.id, { colour: Number(col.value) }));
        const size = h('select', { attrs: { 'aria-label': 'Size' } },
          h('option', { value: 'normal', text: 'Normal text' }),
          h('option', { value: 'double', text: 'Double height' }),
          h('option', { value: 'mosaic', text: 'Mosaic letters' }));
        size.addEventListener('change', () => app.updateTextLine(l0.id, { size: size.value as TextSize }));
        const note = h('p', { class: 'hint dim', style: { margin: '0' } });
        lineUpdaters.push(() => {
          const l = line();
          cb.checked = l.enabled;
          if (document.activeElement !== txt) txt.value = l.text;
          col.value = String(l.colour);
          size.value = l.size;
          // Teletext text can't be black; mosaic letters can.
          (col.options[0] as HTMLOptionElement).disabled = l.size !== 'mosaic';
          const big = app.lineScale(l) >= 5;
          note.textContent = !l.enabled && big
            ? 'Big lettering usually looks best as part of the picture. Tick it to redraw it as mosaic letters or text.'
            : l.enabled && l.size === 'mosaic' ? 'Redrawn as crisp mosaic letters in the teletext font.' : '';
          note.hidden = !note.textContent;
        });
        return h('div', { class: 'list-item' },
          h('label', { class: 'check', style: { margin: '0' } }, cb), txt,
          h('span'), h('div', { class: 'row tight', style: { gap: '2px', margin: '0' } }, col, size),
          h('span'), note,
        );
      }));
    }
    for (const u of lineUpdaters) u();
  });

  const stats = h('p', { class: 'stats' });
  bind(() => {
    if (!app.stats || !app.source) { stats.textContent = ''; return; }
    stats.replaceChildren(
      `${app.stats.controlCells} cells hold colour codes, `,
      h('span', { text: `${app.stats.holdCodes} use Hold Mosaics` }),
      `. Converted in ${Math.round(app.stats.ms)} ms.`,
    );
  });

  const convertBody = h('div', { class: 'panel-body', attrs: { 'data-tab': 'convert' } },
    title('Conversion'),
    section('Image type',
      seg((Object.keys(PRESETS) as PresetId[]).map((id) => ({ value: id, label: PRESETS[id].label })), () => app.settings.preset as PresetId, (v) => app.applyPreset(v), 'Image type'),
      presetHint),
    section('Dithering',
      seg<DitherMode>([
        { value: 'none', label: 'Off' },
        { value: 'floyd', label: 'Diffusion', title: 'Floyd–Steinberg error diffusion' },
        { value: 'atkinson', label: 'Atkinson', title: 'Lighter, higher-contrast diffusion' },
        { value: 'ordered', label: 'Pattern', title: 'Regular Bayer pattern' },
      ], () => app.settings.dither, (v) => set({ dither: v }), 'Dithering'),
      strength),
    section('Adjust',
      slider('Brightness', -1, 1, 0.02, () => app.settings.brightness, (v) => set({ brightness: v })),
      slider('Contrast', -1, 1, 0.02, () => app.settings.contrast, (v) => set({ contrast: v })),
      slider('Saturation', 0, 3, 0.05, () => app.settings.saturation, (v) => set({ saturation: v })),
      slider('Gamma', 0.3, 3, 0.05, () => app.settings.gamma, (v) => set({ gamma: v })),
      slider('Sharpen', 0, 2, 0.05, () => app.settings.sharpen, (v) => set({ sharpen: v })),
      check('Auto levels (stretch to full black–white)', () => app.settings.autoLevels, (v) => set({ autoLevels: v })),
    ),
    section('Sampling',
      seg<Sampling>([
        { value: 'smooth', label: 'Smooth', title: 'Average each mosaic pixel (photos)' },
        { value: 'crisp', label: 'Crisp edges', title: 'Majority colour of each mosaic pixel (flat art)' },
        { value: 'sharp', label: 'Pixel exact', title: 'One source pixel per mosaic pixel (pixel art)' },
      ], () => app.settings.sampling, (v) => set({ sampling: v }), 'Sampling'),
      lineWeight,
    ),
    section('Colours',
      colourToggles,
      hint('Untick colours to keep the page simpler. Black is always available as background.', 'dim'),
      check('Use Hold Mosaics', () => app.settings.allowHold, (v) => set({ allowHold: v })),
      hint('Hold Mosaics lets a colour change repeat the previous block instead of leaving a gap.', 'dim'),
    ),
    h('details', { class: 'section' },
      h('summary', { text: 'Fine tuning' }),
      slider('Colour match', 0.5, 4, 0.1, () => app.settings.chromaWeight, (v) => set({ chromaWeight: v })),
      hint('Higher keeps dull colours from turning into bright teletext colours.', 'dim'),
      slider('Dither calm', 0, 0.6, 0.01, () => app.settings.ditherNoise, (v) => set({ ditherNoise: v })),
      hint('Higher avoids noisy dither between clashing colours.', 'dim'),
      slider('Dither tone', 1, 2.6, 0.05, () => app.settings.ditherGamma, (v) => set({ ditherGamma: v })),
      hint('Lower gives darker, more physically accurate dithering.', 'dim'),
    ),
    section('Text in the image', ocrButton, ocrStatus, ocrList,
      hint('Lines it can read are redrawn crisply: small ones as teletext text, mid-sized ones as mosaic letters in the teletext font, which can also be black. Big lettering starts switched off, as it usually looks best as picture. This runs by itself for logos and flat art. Detection runs in your browser and downloads its engine (several MB) the first time.', 'dim')),
    stats,
  );

  // ---- EDIT --------------------------------------------------------------------------------------------
  const toolHint = h('p', { class: 'hint' });
  const TOOL_HINTS: Record<Tool, string> = {
    place: 'Drag the image to move it; scroll to zoom. Switch to the Edit tools to touch up the result.',
    region: 'Drag on the page to choose where the image goes.',
    pixel: 'Click or drag to draw mosaic pixels. Clicking a lit pixel erases instead; right-click always erases.',
    fill: 'Click to flood-fill an area of mosaic pixels. Right-click fills with background.',
    text: 'Click a cell, then type. Press Esc and a key for control codes, or use the buttons below.',
    select: 'Drag to select cells. Drag the selection to move it. Ctrl+C, Ctrl+X, Ctrl+V and Delete work as usual.',
  };
  bind(() => (toolHint.textContent = TOOL_HINTS[app.tool]));

  const imageNote = h('p', { class: 'hint note' });
  bind(() => {
    imageNote.textContent = app.source
      ? 'An image is loaded: your edits sit on top of it and are kept when you change the conversion. Text you type gets its colour codes automatically.'
      : 'No image loaded: you’re editing the page directly, so colour changes need control codes.';
  });

  // Colour codes as two columns (text | graphics), then the other spacing attributes.
  const codeButtons = h('div', { class: 'codes' }, h('span', { class: 'codes-head', text: 'Text' }), h('span', { class: 'codes-head', text: 'Graphics' }));
  const codeButton = (code: number, label: string, title: string, colour?: number) => {
    const b = button('', () => {
      if (app.tool !== 'text') app.setTool('text');
      app.insertCode(code);
      document.getElementById('page-canvas')?.focus();
    }, { title: `Put “${title}” at the cursor` });
    if (colour) b.append(h('span', { class: 'chip', style: { background: CSS_COLOURS[colour] } }));
    b.append(label);
    return b;
  };
  for (let c = 1; c < 8; c++) {
    codeButtons.append(
      codeButton(c, COLOUR_NAMES[c], `text ${COLOUR_NAMES[c]}`, c),
      codeButton(0x10 + c, COLOUR_NAMES[c], `graphics ${COLOUR_NAMES[c]}`, c),
    );
  }
  const otherCodes: [number, string][] = [
    [0x1d, 'New background'], [0x1c, 'Black background'], [0x1e, 'Hold mosaics'], [0x1f, 'Release mosaics'],
    [0x0d, 'Double height'], [0x0c, 'Normal height'], [0x1a, 'Separated'], [0x19, 'Contiguous'],
    [0x08, 'Flash'], [0x09, 'Steady'], [0x18, 'Conceal'], [0x20, 'Space'],
  ];
  for (const [code, label] of otherCodes) codeButtons.append(codeButton(code, label, label.toLowerCase()));

  const editCount = h('p', { class: 'hint' });
  const clearEditsBtn = button('Clear my edits', () => app.clearEdits(), { cls: 'danger' });
  bind(() => {
    editCount.textContent = app.source ? `${app.edits.size} edited cells on top of the image.` : 'Edits change the page directly.';
    clearEditsBtn.disabled = !app.source || !app.edits.size;
  });

  const editBody = h('div', { class: 'panel-body', attrs: { 'data-tab': 'edit' } },
    title('Touch up'),
    toolHint,
    imageNote,
    section('Pixel colour',
      swatchPicker('Pixel colour', [1, 2, 3, 4, 5, 6, 7], () => app.paintColour, (v) => { app.paintColour = v; app.notify(); }, 'Keep'),
      hint('Keep draws in each cell’s existing colour. With an image loaded you can pick any colour and the codes are added for you.', 'dim')),
    section('Text colour',
      swatchPicker('Text colour', [1, 2, 3, 4, 5, 6, 7], () => app.textColour, (v) => { app.textColour = v; app.notify(); }),
      hint('Used for text typed over an image.', 'dim')),
    section('Control codes', codeButtons,
      h('dl', { class: 'keys' }, h('dt', { text: 'Esc, then' }), h('dd', { text: '' }),
        ...ESC_HELP.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]))),
    section('View',
      check('Grid', () => app.view.overlays.grid, (v) => { app.view.overlays.grid = v; app.notify(); }),
      check('Show control codes', () => app.view.overlays.codes, (v) => { app.view.overlays.codes = v; app.notify(); }),
      check('Reveal concealed text', () => app.view.overlays.reveal, (v) => { app.view.overlays.reveal = v; app.view.refresh(); app.notify(); }),
      check('Mark my edits', () => app.showEdits, (v) => { app.showEdits = v; app.notify(); }, () => !app.source),
    ),
    section('Your edits', editCount, clearEditsBtn),
  );

  // ---- EXPORT ------------------------------------------------------------------------------------------
  const pageNum = h('input', { type: 'text', value: '100', maxLength: 3, size: 3, attrs: { 'aria-label': 'Page number', inputmode: 'numeric', pattern: '[1-8][0-9A-Fa-f]{2}' } });
  const desc = h('input', { type: 'text', value: '', placeholder: 'Description', attrs: { 'aria-label': 'Description' } });
  desc.style.width = '100%';
  const linkInput = h('input', { type: 'text', placeholder: 'Paste an edit.tf or zxnet link', attrs: { 'aria-label': 'Page link' } });
  linkInput.style.width = '100%';
  const importFile = h('input', { type: 'file', accept: '.tti,.ttix,.bin', class: 'sr-only', attrs: { tabindex: -1 } });
  importFile.addEventListener('change', async () => {
    const f = importFile.files?.[0];
    importFile.value = '';
    if (!f) return;
    const buf = new Uint8Array(await f.arrayBuffer());
    const p = /\.ttix?$/i.test(f.name) ? fromTTI(new TextDecoder('latin1').decode(buf)) : fromBin(buf);
    app.importPage(p);
    app.flash(`Opened ${f.name}.`);
  });

  const pageNumber = () => {
    const v = parseInt(pageNum.value, 16);
    return v >= 0x100 && v <= 0x8ff ? v : 0x100;
  };
  const baseName = () => (app.source?.name.replace(/\.[^.]+$/, '') || 'teletext') + `-p${pageNumber().toString(16)}`;

  const exportBody = h('div', { class: 'panel-body', attrs: { 'data-tab': 'export' } },
    title('Export'),
    section('Open in an editor',
      h('div', { class: 'row' },
        button('Open in zxnet', () => window.open(zxnetUrl(app.page), '_blank', 'noopener'), { cls: 'primary' }),
        button('Open in edit.tf', () => window.open(editTfUrl(app.page), '_blank', 'noopener')),
      ),
      h('div', { class: 'row' },
        button('Copy zxnet link', async () => {
          await navigator.clipboard.writeText(zxnetUrl(app.page));
          app.flash('Link copied.');
        }),
        button('Copy edit.tf link', async () => {
          await navigator.clipboard.writeText(editTfUrl(app.page));
          app.flash('Link copied.');
        }),
      ),
      hint('The whole page travels in the link, so nothing is uploaded.', 'dim'),
    ),
    section('Download',
      h('div', { class: 'row' }, h('span', { text: 'Page' }), pageNum, desc),
      h('div', { class: 'row' },
        button('.tti page', () => download(new Blob([toTTI(app.page, { pageNumber: pageNumber(), description: desc.value || 'Teletext Transposer' })], { type: 'text/plain' }), `${baseName()}.tti`)),
        button('.bin', () => download(new Blob([toBin(app.page) as BlobPart]), `${baseName()}.bin`)),
        button('PNG', async () => download(await app.view.exportPng(2, true), `${baseName()}.png`), { title: '4:3 TV shape, 2× size' }),
        button('PNG 1:1', async () => download(await app.view.exportPng(1, false), `${baseName()}-480x500.png`), { title: '480×500 raw pixels' }),
      ),
      hint('.tti works with vbit2 and other teletext inserters. .bin is the raw 25×40 page.', 'dim'),
    ),
    section('Open or start a page',
      h('div', { class: 'row' }, linkInput),
      h('div', { class: 'row' },
        button('Open link', () => {
          const p = decodeHash(linkInput.value);
          if (!p) return app.flash('That doesn’t look like an edit.tf or zxnet page link.');
          app.importPage(p);
          linkInput.value = '';
          app.flash('Page opened.');
        }),
        button('Open .tti or .bin file', () => importFile.click()),
        importFile,
      ),
      h('div', { class: 'row' },
        button('New black page', () => {
          if (confirm('Start a new black page? This removes the image and your edits. You can undo it.')) app.newPage(0);
        }, { cls: 'danger' }),
        button('New white page', () => {
          if (confirm('Start a new white page? This removes the image and your edits. You can undo it.')) app.newPage(7);
        }, { cls: 'danger' }),
      ),
      hint('A white page starts every row with a “new background” code. Text you type on it needs a colour code first, or it is white on white.', 'dim'),
    ),
    section('About',
      hint('Pages are Level 1 teletext (40×25 cells, 8 colours). Text uses the Bedstead font by Ben Harris (public domain).', 'dim'),
    ),
  );

  // ---- tabs + fastext ------------------------------------------------------------------------------------
  const bodies: Record<Tab, HTMLElement> = { source: sourceBody, convert: convertBody, edit: editBody, export: exportBody };
  const fastext = h('nav', { class: 'fastext', attrs: { role: 'tablist', 'aria-label': 'Sections' } });
  const labels: Record<Tab, string> = { source: 'Source', convert: 'Convert', edit: 'Edit', export: 'Export' };
  for (const t of Object.keys(bodies) as Tab[]) {
    const b = h('button', { type: 'button', text: labels[t], attrs: { role: 'tab', 'data-tab': t }, on: { click: () => app.setTab(t) } });
    fastext.append(b);
    bind(() => b.setAttribute('aria-selected', String(app.tab === t)));
  }
  panel.append(...Object.values(bodies), fastext);
  bind(() => {
    for (const [t, el] of Object.entries(bodies)) el.hidden = app.tab !== t;
    panel.style.setProperty('--tab', TAB_COLOUR[app.tab]);
  });

  // ---- toolbar -----------------------------------------------------------------------------------------
  const toolDefs: { tool: Tool; label: string; title: string; needsSource?: boolean }[] = [
    { tool: 'place', label: 'Move image', title: 'Drag the image, scroll to zoom', needsSource: true },
    { tool: 'region', label: 'Image area', title: 'Drag to choose where the image goes', needsSource: true },
    { tool: 'pixel', label: 'Pixels', title: 'Draw mosaic pixels' },
    { tool: 'fill', label: 'Fill', title: 'Flood-fill mosaic pixels' },
    { tool: 'text', label: 'Text', title: 'Type text and control codes' },
    { tool: 'select', label: 'Select', title: 'Select, move, copy and paste cells' },
  ];
  for (const d of toolDefs) {
    const b = button(d.label, () => {
      app.setTool(d.tool);
      app.setTab(d.tool === 'place' || d.tool === 'region' ? 'source' : 'edit');
      document.getElementById('page-canvas')?.focus();
    }, { title: d.title, pressed: false });
    toolbar.append(b);
    bind(() => {
      b.setAttribute('aria-pressed', String(app.tool === d.tool));
      b.disabled = !!d.needsSource && !app.source;
    });
  }
  toolbar.append(h('span', { class: 'sep' }));
  const compareBtn = button('Compare', () => {}, { title: 'Hold to see the original image' });
  const startCompare = () => { app.compare = true; app.notify(); };
  const endCompare = () => { if (app.compare) { app.compare = false; app.notify(); } };
  compareBtn.addEventListener('pointerdown', startCompare);
  compareBtn.addEventListener('pointerup', endCompare);
  compareBtn.addEventListener('pointerleave', endCompare);
  compareBtn.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') startCompare(); });
  compareBtn.addEventListener('keyup', endCompare);
  bind(() => {
    compareBtn.disabled = !app.source;
    compareBtn.setAttribute('aria-pressed', String(app.compare));
  });
  const gridBtn = button('Grid', () => { app.view.overlays.grid = !app.view.overlays.grid; app.notify(); }, { pressed: false });
  const codesBtn = button('Codes', () => { app.view.overlays.codes = !app.view.overlays.codes; app.notify(); }, { pressed: false, title: 'Show control codes' });
  bind(() => {
    gridBtn.setAttribute('aria-pressed', String(app.view.overlays.grid));
    codesBtn.setAttribute('aria-pressed', String(app.view.overlays.codes));
  });
  toolbar.append(compareBtn, gridBtn, codesBtn, h('span', { class: 'spacer' }));
  const undoBtn = button('Undo', () => app.undo(), { title: 'Ctrl+Z' });
  const redoBtn = button('Redo', () => app.redo(), { title: 'Ctrl+Shift+Z' });
  bind(() => {
    undoBtn.disabled = !app.canUndo;
    redoBtn.disabled = !app.canRedo;
  });
  toolbar.append(undoBtn, redoBtn);

  return { openFilePicker: () => fileInput.click() };
}

function sameRegion(a: { col: number; row: number; cols: number; rows: number }, b: { col: number; row: number; cols: number; rows: number }) {
  return a.col === b.col && a.row === b.row && a.cols === b.cols && a.rows === b.rows;
}

function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
