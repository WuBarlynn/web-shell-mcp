// Manual-binding reader for DOM-grid terminals (route "G"): the user picks the
// output root once, and rows are reconstructed from block-level elements.
// No text is collected from hidden nodes, scripts, form controls or canvases.

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'TFOOT',
  'THEAD',
  'TR',
  'UL',
]);

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'CANVAS',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'VIDEO',
  'AUDIO',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'BUTTON',
]);

export function isBlockTag(tag: string): boolean {
  return BLOCK_TAGS.has(tag);
}

function isHidden(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  const style = (el as HTMLElement).style;
  return !!style && (style.display === 'none' || style.visibility === 'hidden');
}

function cleanLine(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+$/, '');
}

/**
 * Reconstruct visible rows. Block elements delimit lines, <br> breaks a line,
 * text nodes keep their spacing (terminal alignment depends on it). Empty blocks
 * are kept as blank rows between content; leading/trailing blank rows are
 * dropped because they usually come from wrapper containers.
 */
export function domGridRows(root: HTMLElement): string[] {
  const raw: string[] = [];
  let cur = '';
  const flush = () => {
    raw.push(cur);
    cur = '';
  };

  const appendText = (value: string) => {
    const text = value.replace(/\u00a0/g, ' ');
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) flush();
      cur += parts[i];
    }
  };

  const walk = (node: Node, depth: number): void => {
    if (depth > 60) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue || '';
      // Pretty-printed markup leaves whitespace-only nodes between blocks; they
      // are layout noise, not terminal rows. Inside a line, keep them as-is.
      if (!value.trim()) {
        if (cur) appendText(value);
        return;
      }
      appendText(value);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (SKIP_TAGS.has(el.tagName) || isHidden(el)) return;
    if (el.tagName === 'BR') {
      flush();
      return;
    }
    const block = BLOCK_TAGS.has(el.tagName);
    if (block && cur.trim()) flush();
    let blockChildren = 0;
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((child as Element).tagName)) blockChildren++;
      walk(child, depth + 1);
    }
    // A wrapper whose children already produced rows must not add an empty row;
    // a leaf empty block is a real blank line in the output.
    if (block && (cur.trim() || blockChildren === 0)) flush();
  };

  walk(root, 0);
  if (cur.trim()) flush();

  const lines = raw.map(cleanLine);
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines;
}

export function domGridSnapshot(root: HTMLElement) {
  const rows = domGridRows(root);
  if (!rows.length) throw new Error('the manually bound terminal currently has no readable text');
  const cols = rows.reduce((a, r) => Math.max(a, r.length), 0);
  return {
    mode: 'dom-grid',
    text: rows.join('\n'),
    // DOM rows carry no wrap metadata; a row is whatever the page laid out.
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
