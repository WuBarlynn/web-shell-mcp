// Runs in the page's MAIN world at document_start. Bundled into a single IIFE
// by scripts/build-extension.mjs; discovers xterm.js terminals through generic
// heuristics, reads them, and routes input to them.
import { domGridRows, domGridSnapshot } from './adapters/dom-grid';
import { htermRows, htermScreens, htermSnapshot } from './adapters/hterm';
import { cancelPick, startPick } from './binding/picker';
import { canvasModels, canvasSnapshot, canvasTerminalModels, canvasTextGrid, installCanvasHooks } from './canvas/model';
import { idFor, invalidate, isRetired, pruneDetached, registrationFor, type TerminalIdentity } from './discovery/registry';
import { scanPage } from './discovery/roots';
import { domRows, resolveTerminal, type TermBuffer, type XtermLike } from './discovery/xterm';
import { keyEv, MAX_INPUT_CHARS, namedKeyBytes, toDomActions } from './input/keys';
import { syntheticActions, syntheticActionsTo, syntheticKeyInput, syntheticKeyInputTo, type InputAction } from './input/synthetic';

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
    if (!bindingPathOk(params)) return null;
    return queryUnique(bindingSelector(params, 'read'));
  }

  // Manual bindings are scoped to one document path. Verify the live location,
  // not a cached URL, so an SPA route change invalidates the binding at once.
  function bindingPathOk(params: any): boolean {
    const expected = params?.binding?.pathPrefix;
    if (typeof expected !== 'string' || !expected) return true;
    try {
      const u = new URL(location.href);
      const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
      return `${u.origin}${path}` === expected;
    } catch {
      return false;
    }
  }

  function stale(message: string): never {
    throw new Error('STALE_SESSION: ' + message);
  }

  // Per-handle manual confirmation that this target is a ready shell. It is
  // scoped to the exact registration id, so an instance swap, remount, mode
  // change or re-binding can never inherit an earlier confirmation.
  const confirmed = new Set<string>();

  function invalidateHandle(id: string): void {
    confirmed.delete(id);
    invalidate(id);
  }

  function identityEqual(a: TerminalIdentity, b: TerminalIdentity): boolean {
    return a.mode === b.mode && a.instance === b.instance && (a.binding ?? null) === (b.binding ?? null);
  }

  // Recompute the identity the element currently exposes. A mismatch with the
  // registered identity means the caller's handle points at a different target.
  function currentIdentity(reg: { el: HTMLElement; identity: TerminalIdentity }, params: any): TerminalIdentity | null {
    const el = reg.el;
    const mode = reg.identity.mode;
    if (mode === 'dom-grid') {
      if (!bindingPathOk(params)) return null;
      const selector = bindingSelector(params, 'read');
      return selector ? { mode, instance: null, binding: selector } : null;
    }
    if (mode === 'canvas') return canvasModels.has(el as HTMLCanvasElement) ? { mode, instance: null } : null;
    if (mode === 'hterm') return el.tagName === 'X-SCREEN' ? { mode, instance: null } : null;
    const term = resolveTerminal(el);
    return term ? { mode: 'instance', instance: term } : { mode: 'dom', instance: null };
  }

  // Resolve a handle and verify it still belongs to the registered target.
  // Never falls back to a newly discovered instance: an old handle must fail
  // instead of silently reading from or writing to a replacement.
  function requireHandle(id: string, params: any): { el: HTMLElement; identity: TerminalIdentity; term: XtermLike | null } {
    const reg = registrationFor(id);
    if (!reg) {
      if (isRetired(id)) stale('this terminal handle was replaced; call list_sessions again.');
      throw new Error('terminal not found (page changed or tab navigated?)');
    }
    if (!reg.el.isConnected) {
      invalidateHandle(id);
      stale('the terminal left the document; call list_sessions again.');
    }
    const identity = currentIdentity(reg, params);
    if (!identity || !identityEqual(identity, reg.identity)) {
      invalidateHandle(id);
      stale('the terminal instance, render mode or manual binding changed; call list_sessions again.');
    }
    return { el: reg.el, identity, term: identity.mode === 'instance' ? (identity.instance as XtermLike) : null };
  }

  function list(params: any) {
    const terms: any[] = [];
    const roots = scanPage();
    const canvasList = canvasTerminalModels();
    const screenList = htermScreens(roots.screens);
    const boundRoot = boundRootFor(params);
    const genericEls: HTMLElement[] = [...roots.xterms, ...roots.screens, ...canvasList.map((m) => m.canvas)];
    for (const el of roots.xterms) {
      const term = resolveTerminal(el);
      const identity: TerminalIdentity = term ? { mode: 'instance', instance: term } : { mode: 'dom', instance: null };
      const id = idFor(el, identity);
      const rect = el.getBoundingClientRect();
      const info: any = {
        id,
        confirmed: confirmed.has(id),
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
      const id = idFor(el, { mode: 'canvas', instance: null });
      const rect = el.getBoundingClientRect();
      const g = canvasTextGrid(m);
      terms.push({
        id,
        confirmed: confirmed.has(id),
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
      const id = idFor(screen, { mode: 'hterm', instance: null });
      const rect = screen.getBoundingClientRect();
      const rows = htermRows(screen);
      const cols = rows.reduce((a, r) => Math.max(a, r.length), 0);
      terms.push({
        id,
        confirmed: confirmed.has(id),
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
      const id = idFor(boundRoot, { mode: 'dom-grid', instance: null, binding: bindingSelector(params, 'read') });
      const rect = boundRoot.getBoundingClientRect();
      const rows = domGridRows(boundRoot);
      terms.push({
        id,
        confirmed: confirmed.has(id),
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
    for (const id of Array.from(confirmed)) {
      if (!registrationFor(id)) confirmed.delete(id);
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
    const { el, identity, term } = requireHandle(String(params.id), params);
    if (identity.mode === 'dom-grid') return domGridSnapshot(el);
    if (identity.mode === 'canvas') {
      const cm = canvasModels.get(el as HTMLCanvasElement);
      if (!cm) stale('the canvas model is no longer available; call list_sessions again.');
      return canvasSnapshot(cm);
    }
    if (identity.mode === 'hterm') return htermSnapshot(el);
    // `view` (newer callers) wins over the legacy `scrollback` boolean; tail
    // reads the end of the buffer even when the user scrolled up.
    const view: 'viewport' | 'tail' | 'history' | undefined =
      params.view === 'tail' ? 'tail' : params.view === 'history' ? 'history' : params.view === 'viewport' ? 'viewport' : undefined;
    const includeScrollback = view ? view === 'history' : params.scrollback !== false;
    const tail = view === 'tail';
    return snapshotOnce(el, term, includeScrollback, tail);
  }

  function domFallbackInput(el: HTMLElement, data: string) {
    // DOM fallback, following xterm's own event handling: printable text goes
    // through an 'input' event with inputType=insertText; control/escape keys
    // are synthesized as keydown events carrying keyCode for evaluateKeyboardEvent.
    const ta = el.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
    if (!ta) throw new Error('INPUT_AMBIGUOUS: no way to send input to this terminal');
    ta.focus();
    try {
      for (const a of toDomActions(data)) {
        if (a.kind === 'text') {
          ta.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: a.data }));
        } else {
          const init: KeyboardEventInit = { key: a.key, ctrlKey: !!a.ctrlKey };
          ta.dispatchEvent(keyEv('keydown', init, a.keyCode));
          ta.dispatchEvent(keyEv('keyup', init, a.keyCode));
        }
      }
    } catch (e: any) {
      throw new Error('DELIVERY_UNKNOWN: the DOM input path failed after dispatch started; verify the screen. ' + String(e?.message || e));
    }
    return { ok: true, mode: 'dom' };
  }

  // One writer is selected before dispatch. Once a channel has been invoked, an
  // exception is reported as DELIVERY_UNKNOWN and never retried on another
  // channel: that would send the same input twice.
  function instanceInput(el: HTMLElement, term: XtermLike, data: string) {
    let readOnly = false;
    try {
      readOnly = !!(term as any).options?.disableStdin;
    } catch {}
    if (readOnly) throw new Error('READ_ONLY: this terminal is read-only (xterm disableStdin=true)');
    const cs = term._core?.coreService;
    if (cs && typeof cs.triggerDataEvent === 'function') {
      try {
        cs.triggerDataEvent(data, true);
        return { ok: true, mode: 'core' };
      } catch (e: any) {
        throw new Error(
          'DELIVERY_UNKNOWN: the terminal input channel threw after being invoked; the data may have been delivered. ' +
            String(e?.message || e)
        );
      }
    }
    if (typeof term.input === 'function') {
      try {
        term.input(data, true);
        return { ok: true, mode: 'input' };
      } catch (e: any) {
        throw new Error(
          'DELIVERY_UNKNOWN: the terminal input channel threw after being invoked; the data may have been delivered. ' +
            String(e?.message || e)
        );
      }
    }
    return domFallbackInput(el, data);
  }

  function input(params: any) {
    const { el, identity, term } = requireHandle(String(params.id), params);
    const data = String(params.data ?? '');
    if (!data) return { ok: true, mode: 'noop' };
    if (data.length > MAX_INPUT_CHARS) {
      throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
    }
    if (identity.mode === 'dom-grid') {
      const target = queryUnique(bindingSelector(params, 'input'));
      if (!target) {
        throw new Error(
          'INPUT_AMBIGUOUS: this manually bound terminal has no usable input field. Bind one in the extension popup or use read_screen only.'
        );
      }
      return syntheticKeyInputTo(target, data);
    }
    if (identity.mode === 'canvas' || identity.mode === 'hterm') return syntheticKeyInput(el, data);
    if (identity.mode === 'dom' || !term) return domFallbackInput(el, data);
    return instanceInput(el, term, data);
  }

  function readActions(params: any): InputAction[] {
    const raw = params?.actions;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 256) {
      throw new Error('ACTIONS_INVALID: actions must be a non-empty array of at most 256 items.');
    }
    const actions: InputAction[] = [];
    let chars = 0;
    for (const item of raw) {
      if (!item || typeof item !== 'object') throw new Error('ACTIONS_INVALID: every action must be an object.');
      if (item.type === 'text') {
        const text = String(item.text ?? '');
        if (!text) throw new Error('ACTIONS_INVALID: text actions must not be empty.');
        chars += text.length;
        actions.push({ type: 'text', text });
      } else if (item.type === 'key') {
        const key = String(item.key ?? '');
        if (!key) throw new Error('ACTIONS_INVALID: key actions need a key name.');
        actions.push({ type: 'key', key });
      } else {
        throw new Error('ACTIONS_INVALID: action type must be "text" or "key".');
      }
    }
    if (chars > MAX_INPUT_CHARS) {
      throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
    }
    return actions;
  }

  function inputActions(params: any) {
    const { el, identity, term } = requireHandle(String(params.id), params);
    const actions = readActions(params);
    // Validate every named key and build the instance byte stream before any
    // channel is invoked, so an unknown key cannot half-deliver a batch.
    let bytes = '';
    for (const a of actions) {
      if (a.type === 'text') {
        bytes += a.text;
        continue;
      }
      const part = namedKeyBytes(a.key);
      if (part === null) throw new Error(`INPUT_AMBIGUOUS: unknown key "${a.key}"`);
      bytes += part;
    }
    if (identity.mode === 'dom-grid') {
      const target = queryUnique(bindingSelector(params, 'input'));
      if (!target) {
        throw new Error(
          'INPUT_AMBIGUOUS: this manually bound terminal has no usable input field. Bind one in the extension popup or use read_screen only.'
        );
      }
      return syntheticActionsTo(target, actions);
    }
    if (identity.mode === 'canvas' || identity.mode === 'hterm') return syntheticActions(el, actions);
    if (identity.mode === 'dom' || !term) {
      const ta = el.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null;
      if (!ta) throw new Error('INPUT_AMBIGUOUS: no way to send input to this terminal');
      return syntheticActionsTo(ta, actions);
    }
    return instanceInput(el, term, bytes);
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
      case 'confirm': {
        const id = String(params?.id ?? '');
        if (!id || id.length > 64) throw new Error('bad terminal id');
        // requireHandle validates that the caller is confirming the exact
        // target that is registered right now, not a replacement.
        requireHandle(id, params);
        confirmed.add(id);
        return { ok: true, confirmed: true };
      }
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
      case 'actions': {
        const id = String(params?.id ?? '');
        if (!id || id.length > 64) throw new Error('bad terminal id');
        return inputActions(params);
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
