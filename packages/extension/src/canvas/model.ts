// Generic canvas terminal capture.
// Some web terminals (e.g. cloud-desktop bastion platforms) render with a raw
// canvas 2D context instead of xterm.js. We hook the 2D context at
// document_start and replay fillText/clearRect/fillRect/drawImage/putImageData
// into a lightweight text model, then rebuild the visible text grid from it.

export interface CanvasTextItem {
  text: string;
  x: number;
  y: number;
  font: string;
  px: number;
  seq: number;
}

export interface CanvasModel {
  canvas: HTMLCanvasElement;
  items: CanvasTextItem[];
  buckets: Map<string, CanvasTextItem[]>;
  ops: number;
  imageOps: number;
  clears: number;
  seq: number;
  lastPx: number;
  lastTouch: number;
  /** Bitmap size the model was built for; a resize invalidates the grid. */
  w: number;
  h: number;
}

const ctxModels = new WeakMap<CanvasRenderingContext2D, CanvasModel>();
export const canvasModels = new WeakMap<HTMLCanvasElement, CanvasModel>();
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

function ensureSize(m: CanvasModel): void {
  const c = m.canvas;
  if (c.width === m.w && c.height === m.h) return;
  // Resizing clears the bitmap; previously captured glyph coordinates no
  // longer describe what is on screen.
  m.w = c.width;
  m.h = c.height;
  m.items = [];
  m.buckets.clear();
  m.clears++;
}

function modelFor(ctx: CanvasRenderingContext2D): CanvasModel {
  let m = ctxModels.get(ctx);
  if (!m) {
    m = {
      canvas: ctx.canvas,
      items: [],
      buckets: new Map(),
      ops: 0,
      imageOps: 0,
      clears: 0,
      seq: 0,
      lastPx: 12,
      lastTouch: Date.now(),
      w: ctx.canvas.width,
      h: ctx.canvas.height,
    };
    ctxModels.set(ctx, m);
    canvasModels.set(ctx.canvas, m);
    canvasModelSet.add(m);
  } else {
    ensureSize(m);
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

export function installCanvasHooks(): void {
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
    ensureSize(m);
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
    ensureSize(m);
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
    ensureSize(m);
    m.imageOps++;
    const img: any = a[0];
    const w = img && img.width;
    const h = img && img.height;
    if (w && h) eraseRect(m, +a[1], +a[2], w, h);
  });
  patch('drawImage', (ctx, a) => {
    const m = ctxModels.get(ctx);
    if (!m) return;
    ensureSize(m);
    const img: any = a[0];
    const srcModel: CanvasModel | undefined = img && img.getContext ? canvasModels.get(img) : undefined;
    if (srcModel) ensureSize(srcModel);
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
    } else if (a.length >= 3) {
      // drawImage(image, dx, dy): keep the destination offset. The old branch
      // copied at 0,0 and lost the position.
      const dx = +a[1], dy = +a[2];
      const sw = srcModel ? srcModel.canvas.width : img?.width || m.canvas.width;
      const sh = srcModel ? srcModel.canvas.height : img?.height || m.canvas.height;
      if (srcModel && (srcModel === m || srcModel.items.length)) {
        copyRegion(m, srcModel, 0, 0, sw, sh, dx, dy, sw, sh);
        return;
      }
      eraseRect(m, dx, dy, sw, sh);
    } else {
      if (srcModel && (srcModel === m || srcModel.items.length)) {
        copyRegion(m, srcModel, 0, 0, srcModel.canvas.width, srcModel.canvas.height, 0, 0, m.canvas.width, m.canvas.height);
        return;
      }
      eraseRect(m, 0, 0, m.canvas.width, m.canvas.height);
    }
  });
}

export function canvasTerminalModels(): CanvasModel[] {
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

export function canvasTextGrid(m: CanvasModel): { text: string; rows: number; cols: number } {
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

export function canvasSnapshot(m: CanvasModel) {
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
