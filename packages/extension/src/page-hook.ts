// Runs in the page's MAIN world at document_start (classic script, no imports).
// Discovers xterm.js terminals through generic heuristics and drives them.
(() => {
  const w = window as any;
  if (w.__wsmHookInstalled) return;
  w.__wsmHookInstalled = true;

  interface TermLine {
    translateToString(trimRight?: boolean): string;
    isWrapped: boolean;
  }
  interface TermBuffer {
    type: string;
    cursorX: number;
    cursorY: number;
    length: number;
    getLine(y: number): TermLine | undefined;
  }
  interface XtermLike {
    cols: number;
    rows: number;
    buffer?: { active?: TermBuffer };
    write?: (...args: any[]) => any;
    onData?: (...args: any[]) => any;
    input?: (data: string, wasUserInput?: boolean) => void;
    element?: HTMLElement;
    _core?: any;
  }

  const elToId = new WeakMap<Element, string>();
  const idToEl = new Map<string, HTMLElement>();
  const elToTerm = new WeakMap<Element, XtermLike | null>();
  const elMissAt = new WeakMap<Element, number>();
  let nextId = 1;

  function quacks(o: any): o is XtermLike {
    if (!o || typeof o !== 'object') return false;
    try {
      return (
        typeof o.write === 'function' &&
        typeof o.onData === 'function' &&
        typeof o.cols === 'number' &&
        typeof o.rows === 'number' &&
        !!o.buffer &&
        !!o.buffer.active &&
        typeof o.buffer.active.getLine === 'function'
      );
    } catch {
      return false;
    }
  }

  function ownsElement(t: XtermLike, el: Element): boolean {
    try {
      const te = t.element as any;
      if (!te || typeof te.contains !== 'function') return false;
      return te === el || te.contains(el) || el.contains(te);
    } catch {
      return false;
    }
  }

  // Generic object-graph BFS from the element and its ancestors (Vue __vue__,
  // React fibers, expando refs, plain JS globals). Budget-capped, never throws.
  function findTerminalNear(el: Element): XtermLike | null {
    for (const k of Object.keys(window)) {
      if (!/term/i.test(k)) continue;
      let v: any;
      try {
        v = (window as any)[k];
      } catch {
        continue;
      }
      if (quacks(v) && ownsElement(v, el)) return v;
    }

    const roots: any[] = [];
    let cur: Element | null = el;
    for (let i = 0; i < 12 && cur; i++) {
      roots.push(cur);
      let names: string[] = [];
      try {
        names = Object.getOwnPropertyNames(cur);
      } catch {}
      for (const name of names) {
        if (name === '__proto__' || name === 'children' || name === 'childNodes' || name === 'parentElement' || name === 'parentNode' || name === 'ownerDocument') continue;
        let v: any;
        try {
          v = (cur as any)[name];
        } catch {
          continue;
        }
        if (v && typeof v === 'object' && !(v instanceof Node) && v !== window) roots.push(v);
      }
      const p: Element | null = cur.parentElement;
      if (p) cur = p;
      else {
        const rn = cur.getRootNode?.() as ShadowRoot | undefined;
        cur = rn && (rn as any).host ? (rn as any).host : null;
      }
    }

    const seen = new WeakSet<object>();
    const queue: any[] = [];
    for (const r of roots) {
      if (r && typeof r === 'object' && !seen.has(r)) {
        seen.add(r);
        queue.push(r);
      }
    }
    let budget = 60000;
    let head = 0;
    while (head < queue.length && budget-- > 0) {
      const o = queue[head++];
      if (quacks(o) && ownsElement(o, el)) return o;
      if (o instanceof Node || o === window || o instanceof Window) continue;
      let names: string[];
      try {
        names = Object.getOwnPropertyNames(o);
      } catch {
        continue;
      }
      if (names.length > 2000) names = names.slice(0, 2000);
      for (const n of names) {
        if (n === '__proto__' || n === 'constructor' || n === 'ownerDocument' || n === 'window' || n === 'document' || n === 'globalThis' || n === 'parent' || n === 'top' || n === 'self' || n === 'frames') continue;
        let v: any;
        try {
          v = o[n];
        } catch {
          continue;
        }
        if (v && typeof v === 'object' && !(v instanceof Node) && v !== window && !seen.has(v)) {
          seen.add(v);
          queue.push(v);
        }
      }
    }
    return null;
  }

  function isUsable(t: XtermLike): boolean {
    try {
      return !!t.buffer?.active?.getLine && typeof t.cols === 'number';
    } catch {
      return false;
    }
  }

  function resolveTerminal(el: HTMLElement): XtermLike | null {
    const cached = elToTerm.get(el);
    // A cached instance is only reused while it still owns this element; apps
    // that dispose and recreate a terminal on the same node must be re-resolved.
    if (cached && isUsable(cached) && ownsElement(cached, el)) return cached;
    if (cached === null) {
      const missAt = elMissAt.get(el) || 0;
      if (Date.now() - missAt < 5000) return null;
    }
    if (cached) elToTerm.delete(el);
    const found = findTerminalNear(el);
    elToTerm.set(el, found);
    if (!found) elMissAt.set(el, Date.now());
    return found;
  }

  function collectXterms(root: Document | ShadowRoot, out: HTMLElement[]): void {
    try {
      out.push(...(Array.from(root.querySelectorAll('.xterm')) as HTMLElement[]));
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const sr = (all[i] as any).shadowRoot as ShadowRoot | null | undefined;
        if (sr) collectXterms(sr, out);
      }
    } catch {}
  }

  function terminalElements(): HTMLElement[] {
    const out: HTMLElement[] = [];
    collectXterms(document, out);
    return out.filter((e) => e.isConnected);
  }

  function domRows(el: HTMLElement): string[] {
    const rowsEl = el.querySelector('.xterm-rows');
    if (rowsEl && rowsEl.children.length) return Array.from(rowsEl.children).map((c) => (c as HTMLElement).textContent || '');
    const acc = el.querySelector('.xterm-accessibility-tree');
    if (acc && acc.children.length) return Array.from(acc.children).map((c) => (c as HTMLElement).textContent || '');
    return [];
  }

  // ---------- generic canvas terminal capture ----------
  // Some web terminals (e.g. cloud-desktop bastion platforms) render with a raw
  // canvas 2D context instead of xterm.js. We hook the 2D context at
  // document_start and replay fillText/clearRect/fillRect/drawImage/putImageData
  // into a lightweight text model, then rebuild the visible text grid from it.
  interface CanvasTextItem {
    text: string;
    x: number;
    y: number;
    font: string;
    px: number;
    seq: number;
  }
  interface CanvasModel {
    canvas: HTMLCanvasElement;
    items: CanvasTextItem[];
    buckets: Map<string, CanvasTextItem[]>;
    ops: number;
    imageOps: number;
    clears: number;
    seq: number;
    lastPx: number;
    lastTouch: number;
  }
  const ctxModels = new WeakMap<CanvasRenderingContext2D, CanvasModel>();
  const canvasModels = new WeakMap<HTMLCanvasElement, CanvasModel>();
  const canvasModelSet = new Set<CanvasModel>();

  function bkey(x: number, y: number, px: number): string {
    return Math.round(px) + '|' + Math.round(x / 4) + '|' + Math.round(y / 3);
  }

  function addItemRaw(m: CanvasModel, it: CanvasTextItem): void {
    const k = bkey(it.x, it.y, it.px);
    const b = m.buckets.get(k);
    if (b) b.push(it);
    else m.buckets.set(k, [it]);
    m.items.push(it);
  }

  function rebuildBuckets(m: CanvasModel): void {
    m.buckets.clear();
    for (const it of m.items) {
      const k = bkey(it.x, it.y, it.px);
      const b = m.buckets.get(k);
      if (b) b.push(it);
      else m.buckets.set(k, [it]);
    }
  }

  function modelFor(ctx: CanvasRenderingContext2D): CanvasModel {
    let m = ctxModels.get(ctx);
    if (!m) {
      m = { canvas: ctx.canvas, items: [], buckets: new Map(), ops: 0, imageOps: 0, clears: 0, seq: 0, lastPx: 12, lastTouch: Date.now() };
      ctxModels.set(ctx, m);
      canvasModels.set(ctx.canvas, m);
      canvasModelSet.add(m);
    }
    return m;
  }

  function shouldTrack(ctx: CanvasRenderingContext2D): boolean {
    const c = ctx.canvas;
    if (!c) return false;
    if (c.isConnected) {
      if (c.width < 64 || c.height < 64) return false;
      if (c.closest && c.closest('.xterm')) return false;
    }
    // Detached canvases are tracked too: some terminals render glyphs into
    // offscreen canvases and blit them with drawImage.
    return true;
  }

  function addTextItem(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
    if (!text || !isFinite(x) || !isFinite(y)) return;
    const m = modelFor(ctx);
    m.ops++;
    m.lastTouch = Date.now();
    let font = '10px monospace';
    try {
      font = ctx.font || font;
    } catch {}
    const pm = /(\d+(?:\.\d+)?)px/.exec(font);
    const px = pm ? parseFloat(pm[1]) : 10;
    m.lastPx = px;
    const k = bkey(x, y, px);
    let bucket = m.buckets.get(k);
    if (bucket) {
      const prev = bucket.find((it) => Math.abs(it.x - x) < 1.5 && Math.abs(it.y - y) < 1.5 && it.px === px);
      if (prev) {
        prev.text = text;
        prev.font = font;
        prev.seq = ++m.seq;
        return;
      }
    } else {
      bucket = [];
      m.buckets.set(k, bucket);
    }
    const item: CanvasTextItem = { text, x, y, font, px, seq: ++m.seq };
    bucket.push(item);
    m.items.push(item);
    if (m.items.length > 8000) {
      m.items.splice(0, 2000);
      rebuildBuckets(m);
    }
  }

  function eraseRect(m: CanvasModel, x: number, y: number, w: number, h: number): void {
    if (!(w > 0) || !(h > 0)) return;
    const x2 = x + w;
    const y2 = y + h;
    const before = m.items.length;
    m.items = m.items.filter((it) => !(it.x >= x - 1 && it.x <= x2 + 1 && it.y >= y - 1 && it.y <= y2 + 1));
    if (m.items.length !== before) rebuildBuckets(m);
  }

  function copyRegion(
    dst: CanvasModel,
    src: CanvasModel,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number
  ): void {
    const scaleX = sw ? dw / sw : 1;
    const scaleY = sh ? dh / sh : 1;
    const moves: CanvasTextItem[] = [];
    for (const it of src.items) {
      if (it.x >= sx && it.x <= sx + sw && it.y >= sy && it.y <= sy + sh) {
        moves.push({
          text: it.text,
          x: dx + (it.x - sx) * scaleX,
          y: dy + (it.y - sy) * scaleY,
          font: it.font,
          px: it.px,
          seq: ++dst.seq,
        });
      }
    }
    eraseRect(dst, dx, dy, dw, dh);
    dst.lastTouch = Date.now();
    for (const mv of moves) addItemRaw(dst, mv);
  }

  function installCanvasHooks(): void {
    if (typeof CanvasRenderingContext2D === 'undefined') return;
    const P = CanvasRenderingContext2D.prototype as any;
    if (P.__wsm2dPatched) return;
    P.__wsm2dPatched = true;
    const patch = (name: string, after: (ctx: CanvasRenderingContext2D, a: IArguments) => void) => {
      const orig = P[name];
      if (typeof orig !== 'function') return;
      P[name] = function (this: CanvasRenderingContext2D) {
        const r = orig.apply(this, arguments);
        try {
          if (shouldTrack(this)) after(this, arguments);
        } catch {}
        return r;
      };
    };
    patch('fillText', (ctx, a) => addTextItem(ctx, String(a[0]), +a[1], +a[2]));
    patch('strokeText', (ctx, a) => addTextItem(ctx, String(a[0]), +a[1], +a[2]));
    patch('clearRect', (ctx, a) => {
      const m = ctxModels.get(ctx);
      if (!m) return;
      const x = +a[0], y = +a[1], w = +a[2], h = +a[3];
      if (x <= 0 && y <= 0 && w >= m.canvas.width * 0.8 && h >= m.canvas.height * 0.8) {
        // full-canvas clear: reset everything, even items outside the nominal bounds
        m.clears++;
        m.items = [];
        m.buckets.clear();
        return;
      }
      if (w * h >= m.canvas.width * m.canvas.height * 0.5) m.clears++;
      eraseRect(m, x, y, w, h);
    });
    patch('fillRect', (ctx, a) => {
      const m = ctxModels.get(ctx);
      if (!m) return;
      const w = +a[2];
      const h = +a[3];
      const px = m.lastPx || 12;
      // Small rects are usually cursors or per-cell backgrounds drawn right
      // before the glyph; only bigger rects act as clears / background repaints.
      if (w >= px * 3 || h >= px * 1.8) eraseRect(m, +a[0], +a[1], w, h);
    });
    patch('putImageData', (ctx, a) => {
      const m = ctxModels.get(ctx);
      if (!m) return;
      m.imageOps++;
      const img: any = a[0];
      const w = img && img.width;
      const h = img && img.height;
      if (w && h) eraseRect(m, +a[1], +a[2], w, h);
    });
    patch('drawImage', (ctx, a) => {
      const m = ctxModels.get(ctx);
      if (!m) return;
      const img: any = a[0];
      const srcModel: CanvasModel | undefined = img && img.getContext ? canvasModels.get(img) : undefined;
      if (a.length >= 9) {
        const sx = +a[1], sy = +a[2], sw = +a[3], sh = +a[4];
        const dx = +a[5], dy = +a[6], dw = +a[7], dh = +a[8];
        if (srcModel && (srcModel === m || srcModel.items.length)) {
          copyRegion(m, srcModel, sx, sy, sw, sh, dx, dy, dw, dh);
          return;
        }
        eraseRect(m, dx, dy, dw, dh);
      } else if (a.length >= 5) {
        const dx = +a[1], dy = +a[2], dw = +a[3], dh = +a[4];
        if (srcModel && (srcModel === m || srcModel.items.length)) {
          copyRegion(m, srcModel, 0, 0, srcModel.canvas.width, srcModel.canvas.height, dx, dy, dw, dh);
          return;
        }
        eraseRect(m, dx, dy, dw, dh);
      } else {
        if (srcModel && (srcModel === m || srcModel.items.length)) {
          copyRegion(m, srcModel, 0, 0, srcModel.canvas.width, srcModel.canvas.height, 0, 0, m.canvas.width, m.canvas.height);
          return;
        }
        eraseRect(m, 0, 0, m.canvas.width, m.canvas.height);
      }
    });
  }

  function canvasTerminalModels(): CanvasModel[] {
    const out: CanvasModel[] = [];
    const now = Date.now();
    for (const m of canvasModelSet) {
      const c = m.canvas;
      if (!c.isConnected) {
        if (now - m.lastTouch > 120000) canvasModelSet.delete(m);
        continue;
      }
      if (c.width < 300 || c.height < 100) continue;
      const n = m.items.length;
      // Text terminals accumulate lots of glyphs and/or repaint often; a chart
      // or illustration with a handful of labels stays below these thresholds.
      if (n >= 8 && (n >= 20 || m.ops >= 60 || m.clears >= 2)) out.push(m);
    }
    return out;
  }

  function isWideChar(ch: string): boolean {
    const c = ch.codePointAt(0) || 0;
    return (
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6)
    );
  }

  function canvasTextGrid(m: CanvasModel): { text: string; rows: number; cols: number } {
    const all = m.items.filter((it) => it.text.trim() !== '');
    if (!all.length) return { text: '', rows: 0, cols: 0 };
    const pxCount = new Map<number, number>();
    for (const it of all) pxCount.set(it.px, (pxCount.get(it.px) || 0) + 1);
    let fontPx = 12;
    let best = -1;
    for (const [px, n] of pxCount) {
      if (n > best) {
        best = n;
        fontPx = px;
      }
    }
    const items = all.filter((it) => Math.abs(it.px - fontPx) <= fontPx * 0.25);
    if (!items.length) return { text: '', rows: 0, cols: 0 };

    // group physical rows by y
    const ys = Array.from(new Set(items.map((it) => Math.round(it.y * 4) / 4))).sort((a, b) => a - b);
    const rowTol = Math.max(2, fontPx * 0.5);
    const groups: { min: number; max: number }[] = [];
    for (const y of ys) {
      const g = groups[groups.length - 1];
      if (g && y - g.max <= rowTol) g.max = y;
      else groups.push({ min: y, max: y });
    }
    const rowOf = (y: number): number => {
      for (let i = 0; i < groups.length; i++) {
        if (y >= groups[i].min - rowTol && y <= groups[i].max + rowTol) return i;
      }
      return groups.length;
    };

    // infer cell width from x positions (monospace grid); measure as fallback
    const xs = Array.from(new Set(items.map((it) => Math.round(it.x * 4) / 4))).sort((a, b) => a - b);
    let cellW = 0;
    for (let i = 1; i < xs.length; i++) {
      const d = xs[i] - xs[i - 1];
      if (d > 0.75 && (cellW === 0 || d < cellW)) cellW = d;
    }
    if (!cellW || cellW < 2 || cellW > fontPx * 2.5) {
      try {
        const sctx = document.createElement('canvas').getContext('2d')!;
        sctx.font = items[0].font;
        cellW = sctx.measureText('M').width || fontPx * 0.6;
      } catch {
        cellW = fontPx * 0.6;
      }
    }
    const minX = xs[0];

    const rows = new Map<number, Map<number, { t: string; span: number }>>();
    let maxCol = 0;
    let maxRow = 0;
    for (const it of items) {
      const r = rowOf(it.y);
      const c = Math.max(0, Math.round((it.x - minX) / cellW));
      let row = rows.get(r);
      if (!row) {
        row = new Map();
        rows.set(r, row);
      }
      let col = c;
      for (const ch of Array.from(it.text)) {
        const wide = isWideChar(ch);
        if (!row.has(col)) row.set(col, { t: ch, span: wide ? 2 : 1 });
        col += wide ? 2 : 1;
      }
      if (col > maxCol) maxCol = col;
      if (r > maxRow) maxRow = r;
    }

    const outLines: string[] = [];
    for (let r = 0; r <= maxRow; r++) {
      const row = rows.get(r);
      let line = '';
      if (row) {
        const cols = Array.from(row.keys()).sort((a, b) => a - b);
        let pos = 0;
        for (const c of cols) {
          if (c < pos) continue;
          if (c > pos) line += ' '.repeat(Math.min(c - pos, 400));
          const cell = row.get(c)!;
          line += cell.t;
          pos = c + cell.span;
        }
        line = line.replace(/\s+$/, '');
      }
      outLines.push(line);
    }
    while (outLines.length && !outLines[outLines.length - 1]) outLines.pop();
    return { text: outLines.join('\n'), rows: outLines.length, cols: Math.round(m.canvas.width / cellW) };
  }

  function canvasSnapshot(m: CanvasModel) {
    const g = canvasTextGrid(m);
    if (!g.text) throw new Error('canvas terminal currently has no readable text on screen');
    const rows = g.text.split('\n');
    return {
      mode: 'canvas',
      text: g.text,
      // Canvas text is reconstructed from glyph positions: whether a row is a
      // soft-wrap continuation is unknowable, so it is reported as null.
      lines: rows.map((text) => ({ text, wrapped: null })),
      cols: g.cols,
      rows: g.rows,
      altScreen: false,
      screen: 'unknown',
      cursor: null,
      bufferLines: g.rows,
      truncated: false,
      url: location.href,
      title: document.title,
    };
  }

  function fireCanvasKey(target: HTMLElement, type: string, init: KeyboardEventInit, keyCode: number, charCode: number): boolean {
    // composed: true mirrors real keyboard events so they cross shadow-DOM
    // boundaries (many canvas terminals live inside web components).
    const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, composed: true, ...init });
    try {
      Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
      Object.defineProperty(ev, 'which', { get: () => (type === 'keypress' ? charCode : keyCode) });
      Object.defineProperty(ev, 'charCode', { get: () => charCode });
    } catch {}
    return target.dispatchEvent(ev);
  }

  function codeForChar(ch: string): string {
    if (ch >= 'a' && ch <= 'z') return 'Key' + ch.toUpperCase();
    if (ch >= 'A' && ch <= 'Z') return 'Key' + ch;
    if (ch >= '0' && ch <= '9') return 'Digit' + ch;
    if (ch === ' ') return 'Space';
    const map: Record<string, string> = {
      '-': 'Minus', _: 'Minus', '=': 'Equal', '+': 'Equal', '[': 'BracketLeft', '{': 'BracketLeft', ']': 'BracketRight', '}': 'BracketRight',
      '\\': 'Backslash', '|': 'Backslash', ';': 'Semicolon', ':': 'Semicolon', "'": 'Quote', '"': 'Quote', ',': 'Comma', '<': 'Comma',
      '.': 'Period', '>': 'Period', '/': 'Slash', '?': 'Slash', '`': 'Backquote', '~': 'Backquote',
      '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', $: 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0',
    };
    return map[ch] || '';
  }

  // Windows virtual key codes for punctuation, as real browsers report them on keydown.
  const VK_BY_CHAR: Record<string, number> = {
    '-': 189, _: 189, '=': 187, '+': 187, '[': 219, '{': 219, ']': 221, '}': 221, '\\': 220, '|': 220,
    ';': 186, ':': 186, "'": 222, '"': 222, ',': 188, '<': 188, '.': 190, '>': 190, '/': 191, '?': 191,
    '`': 192, '~': 192, '!': 49, '@': 50, '#': 51, $: 52, '%': 53, '^': 54, '&': 55, '*': 56, '(': 57, ')': 48,
  };

  // Canvas terminals capture keyboard input through a hidden textarea/input
  // (IME support) or the focused element. Terminal containers often hold more
  // than one field (search boxes, whiteboard/chat inputs), and apps tend to
  // ignore key events aimed at anything but their own hidden input, so score
  // candidates instead of taking the first match in DOM order.
  function keyTargetScore(c: HTMLElement): number {
    let s = 0;
    const cls = typeof c.className === 'string' ? c.className.toLowerCase() : '';
    const id = (c.id || '').toLowerCase();
    const name = (c.getAttribute('name') || '').toLowerCase();
    const type = (c.getAttribute('type') || '').toLowerCase();
    if (/cursorinput|cursor-input|hidden-?input|ime-?input|fake-?input/.test(cls)) s += 200;
    if (id.includes('cursor') || name.includes('cursor')) s += 100;
    if (c.tagName === 'TEXTAREA') s += 50;
    else if (c.tagName === 'INPUT') s += 5;
    if (c.isContentEditable) s -= 50;
    // Visible, labelled fields are almost never the terminal key sink.
    if (c.hasAttribute('placeholder') && !/cursor/i.test(c.getAttribute('placeholder') || '')) s -= 40;
    if (type && type !== 'text') s -= 500;
    if ((c as any).disabled) s -= 500;
    if ((c as any).readOnly) s -= 500;
    if (c.getAttribute('aria-hidden') === 'true') s -= 200;
    try {
      const r = c.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.right <= 0 || r.left < 0 || r.top < 0 || r.bottom <= 0) s += 20;
    } catch {}
    return s;
  }

  const KEY_INPUT_SELECTOR = 'textarea, input[type="text"], input:not([type]), [contenteditable="true"]';
  const MAX_INPUT_CHARS = 128 * 1024;

  function usableKeyCandidate(c: HTMLElement): boolean {
    const type = (c.getAttribute('type') || '').toLowerCase();
    if (c.tagName === 'INPUT' && type && type !== 'text') return false;
    if ((c as any).disabled) return false;
    if ((c as any).readOnly) return false;
    if (c.getAttribute('aria-hidden') === 'true') return false;
    return true;
  }

  function pickKeyTarget(cands: HTMLElement[]): { target: HTMLElement | null; ambiguous: boolean } {
    const usable = cands.filter(usableKeyCandidate);
    if (!usable.length) return { target: null, ambiguous: false };
    if (usable.length === 1) return { target: usable[0], ambiguous: false };
    const scored = usable.map((c) => ({ c, s: keyTargetScore(c) })).sort((a, b) => b.s - a.s);
    // A clear winner (e.g. the cursorInput textarea vs a whiteboard field) is
    // acceptable; two identical-looking fields are not.
    if (scored[0].s - scored[1].s >= 40 && scored[0].s > 0) return { target: scored[0].c, ambiguous: false };
    return { target: null, ambiguous: true };
  }

  function parentOrHost(el: HTMLElement): HTMLElement | null {
    const p = el.parentElement;
    if (p) return p;
    const rn = el.getRootNode?.() as ShadowRoot | undefined;
    return rn && (rn as any).host ? (rn as any).host : null;
  }

  // Only fields inside the terminal's own panel are considered. Falling back to
  // document-wide hidden fields (the old behaviour) could bind a login or search
  // box next to the terminal, so ambiguity is refused instead.
  function findCanvasKeyTarget(el: HTMLElement): HTMLElement {
    let root: HTMLElement | null = el;
    for (let i = 0; i < 8 && root; i++) {
      let cands: HTMLElement[] = [];
      try {
        cands = Array.from(root.querySelectorAll(KEY_INPUT_SELECTOR)) as HTMLElement[];
      } catch {}
      if (cands.length) {
        const picked = pickKeyTarget(cands);
        if (picked.target) return picked.target;
        if (picked.ambiguous) {
          throw new Error(
            'INPUT_AMBIGUOUS: this terminal panel exposes several possible input fields; refusing to guess. Use the terminal manually, or reload the page so a single input can be identified.'
          );
        }
      }
      root = parentOrHost(root);
    }
    // hterm-style screens often receive key events themselves.
    if (el.tagName === 'X-SCREEN') return el;
    throw new Error('INPUT_AMBIGUOUS: no input field could be bound to this terminal; refusing to send keystrokes to the page.');
  }

  function syntheticKeyInput(el: HTMLElement, data: string) {
    if (data.length > MAX_INPUT_CHARS) {
      throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
    }
    const target = findCanvasKeyTarget(el);
    try {
      target.focus({ preventScroll: true });
    } catch {}
    try {
      target.dispatchEvent(new FocusEvent('focus'));
    } catch {}
    const isField = (() => {
      try {
        return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
      } catch {
        return false;
      }
    })();
    for (const a of toDomActions(data)) {
      if (a.kind === 'text') {
        for (const ch of Array.from(a.data)) {
          const c = ch.codePointAt(0) || 0;
          let vk = c;
          if (ch >= 'a' && ch <= 'z') vk = c - 32;
          else if (ch >= 'A' && ch <= 'Z') vk = c;
          else if (ch >= '0' && ch <= '9') vk = c;
          else if (ch === ' ') vk = 32;
          else if (VK_BY_CHAR[ch]) vk = VK_BY_CHAR[ch];
          const shift = /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(ch);
          const init: KeyboardEventInit = { key: ch, code: codeForChar(ch), shiftKey: shift };
          const notCanceled = fireCanvasKey(target, 'keydown', init, vk, 0);
          if (notCanceled) {
            fireCanvasKey(target, 'keypress', init, c, c);
            // Mirror what a real keystroke does to a focused text field:
            // terminals that read the hidden textarea (hterm-style / IME
            // harnesses / input-event listeners) depend on value + input event.
            try {
              if (isField) (target as HTMLTextAreaElement | HTMLInputElement).value += ch;
            } catch {}
            try {
              target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ch }));
            } catch {}
          }
          fireCanvasKey(target, 'keyup', init, vk, 0);
        }
      } else if (a.key === 'Enter') {
        const init: KeyboardEventInit = { key: 'Enter', code: 'Enter' };
        const notCanceled = fireCanvasKey(target, 'keydown', init, 13, 0);
        if (notCanceled) fireCanvasKey(target, 'keypress', init, 13, 13);
        fireCanvasKey(target, 'keyup', init, 13, 0);
      } else {
        const code = a.key.length === 1 ? codeForChar(a.key) : a.key;
        const init: KeyboardEventInit = { key: a.key, code, ctrlKey: !!a.ctrlKey };
        fireCanvasKey(target, 'keydown', init, a.keyCode, 0);
        fireCanvasKey(target, 'keyup', init, a.keyCode, 0);
      }
    }
    return { ok: true, mode: 'keys', via: target.tagName + (isField ? '' : ':nonfield') };
  }

  // ---------- hterm (Chromium Secure Shell / <x-screen> <x-row>) ----------
  function htermRowEls(screen: HTMLElement): Element[] {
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

  function htermScreens(): HTMLElement[] {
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

  function htermRows(screen: HTMLElement): string[] {
    const rows = htermRowEls(screen).map(htermRowText);
    while (rows.length && !rows[rows.length - 1].trim()) rows.pop();
    return rows;
  }

  function htermSnapshot(el: HTMLElement) {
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

  function idFor(el: HTMLElement): string {
    let id = elToId.get(el);
    if (!id) {
      id = 't' + nextId++;
      elToId.set(el, id);
      idToEl.set(id, el);
    }
    return id;
  }

  function list() {
    const terms: any[] = [];
    for (const el of terminalElements()) {
      const id = idFor(el);
      const term = resolveTerminal(el);
      const rect = el.getBoundingClientRect();
      const info: any = {
        id,
        visible: rect.width > 20 && rect.height > 20,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      if (term) {
        let alt = false;
        try {
          alt = term.buffer?.active?.type === 'alternate';
        } catch {}
        info.cols = term.cols;
        info.rows = term.rows;
        info.mode = 'instance';
        info.altScreen = alt;
        info.screen = alt ? 'alternate' : 'normal';
      } else {
        const rows = domRows(el);
        info.cols = 0;
        info.rows = rows.length;
        info.mode = 'dom';
        info.altScreen = false;
        info.screen = 'unknown';
      }
      terms.push(info);
    }
    for (const m of canvasTerminalModels()) {
      const el = m.canvas;
      const id = idFor(el);
      const rect = el.getBoundingClientRect();
      const g = canvasTextGrid(m);
      terms.push({
        id,
        visible: rect.width > 20 && rect.height > 20,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        cols: g.cols,
        rows: g.rows,
        mode: 'canvas',
        altScreen: false,
        screen: 'unknown',
      });
    }
    for (const screen of htermScreens()) {
      const id = idFor(screen);
      const rect = screen.getBoundingClientRect();
      const rows = htermRows(screen);
      const cols = rows.reduce((a, r) => Math.max(a, r.length), 0);
      terms.push({
        id,
        visible: rect.width > 20 && rect.height > 20,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        cols,
        rows: rows.length,
        mode: 'hterm',
        altScreen: false,
        screen: 'unknown',
      });
    }
    for (const [id, el] of idToEl) {
      if (el.isConnected) continue;
      // Drop both directions of the mapping (and the instance cache) so a node
      // that is removed and re-mounted later gets a fresh, usable handle
      // instead of handing out an id that snapshot() can no longer resolve.
      idToEl.delete(id);
      elToId.delete(el);
      elToTerm.delete(el);
      elMissAt.delete(el);
    }
    return { url: location.href, title: document.title, terminals: terms };
  }

  const HISTORY_LINE_LIMIT = 2000;
  const WRAP_LOOKBACK_LIMIT = 64;

  interface PhysRow {
    text: string;
    wrapped: boolean | null;
  }

  function readPhysicalRows(buf: TermBuffer, start: number, end: number): PhysRow[] {
    const out: PhysRow[] = [];
    for (let i = start; i < end; i++) {
      const line = buf.getLine(i);
      out.push({ text: line ? line.translateToString(true) : '', wrapped: line ? !!line.isWrapped : false });
    }
    return out;
  }

  function mergeLogicalRows(rows: PhysRow[]): string[] {
    const logical: string[] = [];
    for (const row of rows) {
      if (row.wrapped === true && logical.length) logical[logical.length - 1] += row.text;
      else logical.push(row.text);
    }
    return logical;
  }

  // Reads only the rows that are actually needed:
  //  - viewport: from buffer.viewportY for terminal.rows rows (plus a bounded
  //    lookback when the first visible row is the tail of a wrapped line);
  //  - history: a bounded tail window instead of the whole scrollback.
  function instanceSnapshot(term: XtermLike, includeScrollback: boolean) {
    const buf = term.buffer!.active!;
    const total = buf.length;
    const rows = Math.max(1, term.rows);
    const anyBuf = buf as any;
    const baseY = typeof anyBuf.baseY === 'number' ? anyBuf.baseY : Math.max(0, total - rows);
    const viewportY = typeof anyBuf.viewportY === 'number' ? anyBuf.viewportY : baseY;

    let start: number;
    let end: number;
    let truncated = false;
    let truncatedReason: string | undefined;
    if (includeScrollback) {
      end = total;
      start = Math.max(0, total - HISTORY_LINE_LIMIT);
      if (start > 0) {
        truncated = true;
        truncatedReason = 'HISTORY_LIMIT';
      }
    } else {
      start = Math.min(Math.max(0, viewportY), total);
      end = Math.min(total, start + rows);
      let back = 0;
      let probe = start;
      while (probe > 0 && back < WRAP_LOOKBACK_LIMIT) {
        const line = buf.getLine(probe);
        if (!line || !line.isWrapped) break;
        probe--;
        back++;
      }
      if (probe < start) start = probe;
      if (start > 0 && back >= WRAP_LOOKBACK_LIMIT) {
        truncated = true;
        truncatedReason = 'WRAP_LOOKBACK';
      }
    }

    const physical = readPhysicalRows(buf, start, end);
    const logical = mergeLogicalRows(physical);
    while (logical.length && !logical[logical.length - 1].trim()) logical.pop();

    // cursorY is relative to baseY, so convert it into viewport coordinates and
    // report null when the cursor is outside the visible area.
    const cursorAbs = baseY + (typeof anyBuf.cursorY === 'number' ? anyBuf.cursorY : 0);
    const cursorRow = cursorAbs - viewportY;
    const cursor = cursorRow >= 0 && cursorRow < rows ? { x: buf.cursorX, y: cursorRow } : null;

    return {
      mode: 'instance',
      text: logical.join('\n'),
      lines: physical,
      cols: term.cols,
      rows: term.rows,
      altScreen: buf.type === 'alternate',
      screen: buf.type === 'alternate' ? 'alternate' : 'normal',
      cursor,
      bufferLines: total,
      viewportY,
      baseY,
      truncated,
      truncatedReason,
      url: location.href,
      title: document.title,
    };
  }

  function snapshotOnce(el: HTMLElement, term: XtermLike | null, includeScrollback: boolean) {
    if (term) return instanceSnapshot(term, includeScrollback);
    const rows = domRows(el);
    if (!rows.length) throw new Error('no xterm instance found and no readable DOM rows (canvas-only renderer?)');
    const lines = rows.slice();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return {
      mode: 'dom',
      text: lines.join('\n'),
      // The DOM fallback cannot tell soft wraps from hard breaks.
      lines: lines.map((text) => ({ text, wrapped: null })),
      cols: 0,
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


  function snapshot(params: any) {
    const el = idToEl.get(String(params.id));
    if (!el || !el.isConnected) throw new Error('terminal not found (page changed or tab navigated?)');
    const cm = canvasModels.get(el as HTMLCanvasElement);
    if (cm) return canvasSnapshot(cm);
    if (el.tagName === 'X-SCREEN') return htermSnapshot(el);
    const includeScrollback = params.scrollback !== false;
    const term = resolveTerminal(el);
    try {
      return snapshotOnce(el, term, includeScrollback);
    } catch (e) {
      // Instance may have been disposed and recreated; retry once with a fresh lookup.
      const again = findTerminalNear(el);
      elToTerm.set(el, again);
      if (again === term) throw e;
      return snapshotOnce(el, again, includeScrollback);
    }
  }

  function keyEv(type: string, init: KeyboardEventInit, keyCode: number): KeyboardEvent {
    const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    try {
      Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
      Object.defineProperty(ev, 'which', { get: () => keyCode });
    } catch {}
    return ev;
  }

  type DomAction = { kind: 'text'; data: string } | { kind: 'key'; key: string; keyCode: number; ctrlKey?: boolean };

  const ESC_SEQS: [string, string, number][] = [
    ['\x1b[A', 'ArrowUp', 38],
    ['\x1b[B', 'ArrowDown', 40],
    ['\x1b[C', 'ArrowRight', 39],
    ['\x1b[D', 'ArrowLeft', 37],
    ['\x1bOA', 'ArrowUp', 38],
    ['\x1bOB', 'ArrowDown', 40],
    ['\x1bOC', 'ArrowRight', 39],
    ['\x1bOD', 'ArrowLeft', 37],
    ['\x1bOH', 'Home', 36],
    ['\x1bOF', 'End', 35],
    ['\x1b[H', 'Home', 36],
    ['\x1b[F', 'End', 35],
    ['\x1b[5~', 'PageUp', 33],
    ['\x1b[6~', 'PageDown', 34],
    ['\x1b[3~', 'Delete', 46],
    ['\x1b[2~', 'Insert', 45],
  ];

  function toDomActions(data: string): DomAction[] {
    const actions: DomAction[] = [];
    let text = '';
    const flush = () => {
      if (text) {
        actions.push({ kind: 'text', data: text });
        text = '';
      }
    };
    for (let i = 0; i < data.length; i++) {
      const rest = data.slice(i);
      const seq = ESC_SEQS.find(([s]) => rest.startsWith(s));
      if (seq) {
        flush();
        actions.push({ kind: 'key', key: seq[1], keyCode: seq[2] });
        i += seq[0].length - 1;
        continue;
      }
      const ch = data[i];
      const c = data.charCodeAt(i);
      if (ch === '\r' || ch === '\n') {
        flush();
        actions.push({ kind: 'key', key: 'Enter', keyCode: 13 });
      } else if (ch === '\x7f' || ch === '\b') {
        flush();
        actions.push({ kind: 'key', key: 'Backspace', keyCode: 8 });
      } else if (ch === '\t') {
        flush();
        actions.push({ kind: 'key', key: 'Tab', keyCode: 9 });
      } else if (ch === '\x1b') {
        flush();
        actions.push({ kind: 'key', key: 'Escape', keyCode: 27 });
      } else if (c >= 1 && c <= 26) {
        flush();
        const letter = String.fromCharCode(96 + c);
        actions.push({ kind: 'key', key: letter, keyCode: 64 + c, ctrlKey: true });
      } else {
        text += ch;
      }
    }
    flush();
    return actions;
  }

  function input(params: any) {
    const el = idToEl.get(String(params.id));
    if (!el || !el.isConnected) throw new Error('terminal not found (page changed or tab navigated?)');
    const data = String(params.data ?? '');
    if (!data) return { ok: true, mode: 'noop' };
    if (data.length > MAX_INPUT_CHARS) {
      throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
    }
    if (canvasModels.has(el as HTMLCanvasElement) && !resolveTerminal(el)) return syntheticKeyInput(el, data);
    if (el.tagName === 'X-SCREEN') return syntheticKeyInput(el, data);
    const term = resolveTerminal(el);
    if (term) {
      let readOnly = false;
      try {
        readOnly = !!(term as any).options?.disableStdin;
      } catch {}
      if (readOnly) throw new Error('this terminal is read-only (xterm disableStdin=true)');
      try {
        const cs = term._core?.coreService;
        if (cs && typeof cs.triggerDataEvent === 'function') {
          cs.triggerDataEvent(data, true);
          return { ok: true, mode: 'core' };
        }
      } catch {}
      try {
        if (typeof term.input === 'function') {
          term.input(data, true);
          return { ok: true, mode: 'input' };
        }
      } catch {}
    }
    // DOM fallback, following xterm's own event handling: printable text goes
    // through an 'input' event with inputType=insertText; control/escape keys
    // are synthesized as keydown events carrying keyCode for evaluateKeyboardEvent.
    const ta = el.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
    if (!ta) throw new Error('no way to send input to this terminal');
    ta.focus();
    for (const a of toDomActions(data)) {
      if (a.kind === 'text') {
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: a.data }));
      } else {
        const init: KeyboardEventInit = { key: a.key, ctrlKey: !!a.ctrlKey };
        ta.dispatchEvent(keyEv('keydown', init, a.keyCode));
        ta.dispatchEvent(keyEv('keyup', init, a.keyCode));
      }
    }
    return { ok: true, mode: 'dom' };
  }

  function handle(method: string, params: any): any {
    switch (method) {
      case 'list':
        return list();
      case 'snapshot': {
        const id = String(params?.id ?? '');
        if (!id || id.length > 64) throw new Error('bad terminal id');
        return snapshot(params);
      }
      case 'input': {
        const id = String(params?.id ?? '');
        if (!id || id.length > 64) throw new Error('bad terminal id');
        return input(params);
      }
      default:
        throw new Error('unknown method ' + method);
    }
  }

  installCanvasHooks();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__wsm !== 'req') return;
    let result: any;
    let error: string | undefined;
    try {
      result = handle(String(d.method), d.params || {});
    } catch (e: any) {
      error = String(e?.message || e);
    }
    window.postMessage({ __wsm: 'res', id: d.id, ok: !error, result, error }, '*');
  });
})();
