// xterm.js discovery: find a live Terminal instance behind a DOM element and,
// when no instance is reachable, read the rows xterm already rendered.

export interface TermLine {
  translateToString(trimRight?: boolean): string;
  isWrapped: boolean;
}

export interface TermBuffer {
  type: string;
  cursorX: number;
  cursorY: number;
  length: number;
  getLine(y: number): TermLine | undefined;
}

export interface XtermLike {
  cols: number;
  rows: number;
  buffer?: { active?: TermBuffer };
  write?: (...args: any[]) => any;
  onData?: (...args: any[]) => any;
  input?: (data: string, wasUserInput?: boolean) => void;
  element?: HTMLElement;
  _core?: any;
}

const elToTerm = new WeakMap<Element, XtermLike | null>();
const elMissAt = new WeakMap<Element, number>();

export function quacks(o: any): o is XtermLike {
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
export function findTerminalNear(el: Element): XtermLike | null {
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

export function isUsable(t: XtermLike): boolean {
  try {
    return !!t.buffer?.active?.getLine && typeof t.cols === 'number';
  } catch {
    return false;
  }
}

export function resolveTerminal(el: HTMLElement): XtermLike | null {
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

// Re-resolve after a read failed: the instance may have been disposed and
// recreated on the same element.
export function refreshTerminal(el: HTMLElement): XtermLike | null {
  const found = findTerminalNear(el);
  elToTerm.set(el, found);
  return found;
}

// Drop cached lookups for an element that left the document, so a node that is
// re-mounted later gets a fresh, usable handle.
export function forgetTerminal(el: Element): void {
  elToTerm.delete(el);
  elMissAt.delete(el);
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

export function terminalElements(): HTMLElement[] {
  const out: HTMLElement[] = [];
  collectXterms(document, out);
  return out.filter((e) => e.isConnected);
}

export function domRows(el: HTMLElement): string[] {
  const rowsEl = el.querySelector('.xterm-rows');
  if (rowsEl && rowsEl.children.length) return Array.from(rowsEl.children).map((c) => (c as HTMLElement).textContent || '');
  const acc = el.querySelector('.xterm-accessibility-tree');
  if (acc && acc.children.length) return Array.from(acc.children).map((c) => (c as HTMLElement).textContent || '');
  return [];
}
