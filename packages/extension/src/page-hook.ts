// Runs in the page's MAIN world at document_start. Bundled into a single IIFE
// by scripts/build-extension.mjs; discovers xterm.js terminals through generic
// heuristics, reads them, and routes input to them.
import { domGridRows, domGridSnapshot } from './adapters/dom-grid';
import { htermRows, htermScreens, htermSnapshot } from './adapters/hterm';
import { cancelPick, startPick } from './binding/picker';
import { canvasModels, canvasSnapshot, canvasTerminalModels, canvasTextGrid, installCanvasHooks } from './canvas/model';
import { elementFor, idFor, pruneDetached } from './discovery/registry';
import { scanPage } from './discovery/roots';
import { domRows, refreshTerminal, resolveTerminal, type TermBuffer, type XtermLike } from './discovery/xterm';
import { keyEv, MAX_INPUT_CHARS, toDomActions } from './input/keys';
import { syntheticKeyInput, syntheticKeyInputTo } from './input/synthetic';

(() => {
  const w = window as any;
  if (w.__wsmHookInstalled) return;
  w.__wsmHookInstalled = true;

  // Manual binding: the user picked an output root and (optionally) an input
  // field in the popup. Only the exact stored selector is used; there is no
  // document-wide fallback when it stops matching.
  function bindingSelector(params: any, kind: 'read' | 'input'): string | null {
    const sel = params?.binding?.[kind]?.selector;
    if (typeof sel !== 'string' || !sel || sel.length > 400) return null;
    return sel;
  }

  function queryUnique(sel: string | null): HTMLElement | null {
    if (!sel) return null;
    try {
      const found = document.querySelectorAll(sel);
      if (found.length !== 1) return null;
      return found[0] instanceof HTMLElement ? (found[0] as HTMLElement) : null;
    } catch {
      return null;
    }
  }

  function boundRootFor(params: any): HTMLElement | null {
    return queryUnique(bindingSelector(params, 'read'));
  }

  function list(params: any) {
    const terms: any[] = [];
    const roots = scanPage();
    const canvasList = canvasTerminalModels();
    const screenList = htermScreens(roots.screens);
    const boundRoot = boundRootFor(params);
    const genericEls: HTMLElement[] = [...roots.xterms, ...roots.screens, ...canvasList.map((m) => m.canvas)];
    for (const el of roots.xterms) {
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
    for (const m of canvasList) {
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
    for (const screen of screenList) {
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
    if (boundRoot && !genericEls.some((el) => el === boundRoot || boundRoot.contains(el) || el.contains(boundRoot))) {
      const id = idFor(boundRoot);
      const rect = boundRoot.getBoundingClientRect();
      const rows = domGridRows(boundRoot);
      terms.push({
        id,
        visible: rect.width > 20 && rect.height > 20,
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        cols: rows.reduce((a, r) => Math.max(a, r.length), 0),
        rows: rows.length,
        mode: 'dom-grid',
        altScreen: false,
        screen: 'unknown',
      });
    }
    pruneDetached();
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
  //  - tail: the last terminal.rows rows of the buffer (baseY), regardless of
  //    where the user scrolled;
  //  - history: a bounded tail window instead of the whole scrollback.
  function instanceSnapshot(term: XtermLike, includeScrollback: boolean, tail: boolean) {
    const buf = term.buffer!.active!;
    const total = buf.length;
    const rows = Math.max(1, term.rows);
    const anyBuf = buf as any;
    const baseY = typeof anyBuf.baseY === 'number' ? anyBuf.baseY : Math.max(0, total - rows);
    const viewportY = typeof anyBuf.viewportY === 'number' ? anyBuf.viewportY : baseY;
    const viewTop = tail ? baseY : viewportY;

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
      start = Math.min(Math.max(0, viewTop), total);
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

    // cursorY is relative to baseY, so convert it into view coordinates and
    // report null when the cursor is outside the visible area.
    const cursorAbs = baseY + (typeof anyBuf.cursorY === 'number' ? anyBuf.cursorY : 0);
    const cursorRow = cursorAbs - viewTop;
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

  function snapshotOnce(el: HTMLElement, term: XtermLike | null, includeScrollback: boolean, tail: boolean) {
    if (term) return instanceSnapshot(term, includeScrollback, tail);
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
    const el = elementFor(String(params.id));
    if (!el || !el.isConnected) throw new Error('terminal not found (page changed or tab navigated?)');
    const boundRoot = boundRootFor(params);
    if (boundRoot && el === boundRoot) return domGridSnapshot(el);
    const cm = canvasModels.get(el as HTMLCanvasElement);
    if (cm) return canvasSnapshot(cm);
    if (el.tagName === 'X-SCREEN') return htermSnapshot(el);
    // `view` (newer callers) wins over the legacy `scrollback` boolean; tail
    // reads the end of the buffer even when the user scrolled up.
    const view: 'viewport' | 'tail' | 'history' | undefined =
      params.view === 'tail' ? 'tail' : params.view === 'history' ? 'history' : params.view === 'viewport' ? 'viewport' : undefined;
    const includeScrollback = view ? view === 'history' : params.scrollback !== false;
    const tail = view === 'tail';
    const term = resolveTerminal(el);
    try {
      return snapshotOnce(el, term, includeScrollback, tail);
    } catch (e) {
      // Instance may have been disposed and recreated; retry once with a fresh lookup.
      const again = refreshTerminal(el);
      if (again === term) throw e;
      return snapshotOnce(el, again, includeScrollback, tail);
    }
  }

  function input(params: any) {
    const el = elementFor(String(params.id));
    if (!el || !el.isConnected) throw new Error('terminal not found (page changed or tab navigated?)');
    const data = String(params.data ?? '');
    if (!data) return { ok: true, mode: 'noop' };
    if (data.length > MAX_INPUT_CHARS) {
      throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
    }
    const boundRoot = boundRootFor(params);
    if (boundRoot && el === boundRoot) {
      const target = queryUnique(bindingSelector(params, 'input'));
      if (!target) {
        throw new Error(
          'INPUT_AMBIGUOUS: this manually bound terminal has no usable input field. Bind one in the extension popup or use read_screen only.'
        );
      }
      return syntheticKeyInputTo(target, data);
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
        return list(params);
      case 'pick': {
        const step = params?.step === 'input' ? 'input' : 'root';
        return startPick(step);
      }
      case 'cancelPick':
        cancelPick();
        return { ok: true };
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
    const reply = (result: any, error?: string) => {
      window.postMessage({ __wsm: 'res', id: d.id, ok: !error, result, error }, '*');
    };
    let result: any;
    try {
      result = handle(String(d.method), d.params || {});
    } catch (e: any) {
      reply(undefined, String(e?.message || e));
      return;
    }
    if (result && typeof result.then === 'function') {
      // Long-running requests (pick) resolve later; keep the same reply shape.
      result.then(
        (v: any) => reply(v),
        (e: any) => reply(undefined, String(e?.message || e))
      );
      return;
    }
    reply(result);
  });
})();
