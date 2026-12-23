// hterm adapter (Chromium Secure Shell / GoTTY --term=hterm): reads the
// <x-row> nodes behind <x-screen>, including open shadow roots.
export function htermRowEls(screen: HTMLElement): Element[] {
  try {
    const sr = (screen as any).shadowRoot as ShadowRoot | null;
    if (sr) {
      const rows = sr.querySelectorAll('x-row');
      if (rows.length) return Array.from(rows);
    }
    return Array.from(screen.querySelectorAll('x-row'));
  } catch {
    return [];
  }
}

function htermRowText(row: Element): string {
  try {
    const sr = (row as any).shadowRoot as ShadowRoot | null;
    const src: any = sr && sr.childNodes.length ? sr : row;
    return String(src.textContent || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200b\u200c]/g, '');
  } catch {
    return '';
  }
}

export function htermScreens(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const scan = (root: Document | ShadowRoot) => {
    try {
      root.querySelectorAll('x-screen').forEach((s) => {
        const el = s as HTMLElement;
        if (el.isConnected && htermRowEls(el).length >= 2) out.push(el);
      });
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = (all[i] as any).shadowRoot as ShadowRoot | null;
        if (sr) scan(sr);
      }
    } catch {}
  };
  scan(document);
  return out;
}

export function htermRows(screen: HTMLElement): string[] {
  const rows = htermRowEls(screen).map(htermRowText);
  while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
  return rows;
}

export function htermSnapshot(el: HTMLElement) {
  const rows = htermRows(el);
  if (!rows.length) throw new Error('hterm screen has no readable text');
  const cols = rows.reduce((a, r) => Math.max(a, r.length), 0);
  return {
    mode: 'hterm',
    text: rows.join('\n'),
    lines: rows.map((text) => ({ text, wrapped: null })),
    cols,
    rows: rows.length,
    altScreen: false,
    screen: 'unknown',
    cursor: null,
    bufferLines: rows.length,
    truncated: false,
    url: location.href,
    title: document.title,
  };
}
