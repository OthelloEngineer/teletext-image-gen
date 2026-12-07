type Child = Node | string | null | undefined | false;
type Props = {
  class?: string;
  text?: string;
  attrs?: Record<string, string | number | boolean | undefined>;
  on?: { [K in keyof HTMLElementEventMap]?: (ev: HTMLElementEventMap[K]) => void };
  style?: Partial<CSSStyleDeclaration>;
} & Record<string, unknown>;

/** Tiny element builder. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined) continue;
      if (k === 'class') el.className = v as string;
      else if (k === 'text') el.textContent = v as string;
      else if (k === 'attrs') {
        for (const [ak, av] of Object.entries(v as Record<string, unknown>)) {
          if (av === undefined || av === false) continue;
          el.setAttribute(ak, av === true ? '' : String(av));
        }
      } else if (k === 'on') {
        for (const [ev, fn] of Object.entries(v as Record<string, EventListener>)) el.addEventListener(ev, fn);
      } else if (k === 'style') Object.assign(el.style, v);
      else (el as unknown as Record<string, unknown>)[k] = v;
    }
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function button(label: string, onClick: () => void, opts: { cls?: string; title?: string; pressed?: boolean } = {}): HTMLButtonElement {
  return h('button', {
    class: `btn ${opts.cls ?? ''}`.trim(),
    type: 'button',
    text: label,
    title: opts.title,
    attrs: opts.pressed === undefined ? {} : { 'aria-pressed': String(opts.pressed) },
    on: { click: onClick },
  });
}

let uid = 0;
export function nextId(prefix: string): string {
  return `${prefix}-${++uid}`;
}
