// Synthetic key input for terminals that have no xterm instance (canvas and
// hterm). Picks exactly one input sink inside the terminal's own panel and
// replays the data as keydown/keypress/keyup events; ambiguity is refused
// instead of guessing.
import { codeForChar, fireCanvasKey, MAX_INPUT_CHARS, namedKeyInfo, toDomActions, VK_BY_CHAR } from './keys';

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
const TERMINAL_ROOT_SELECTOR = '.xterm, canvas, x-screen';

function isOffscreen(c: HTMLElement): boolean {
  try {
    const r = c.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.right <= 0 || r.bottom <= 0 || r.left < 0 || r.top < 0) return true;
    const style = getComputedStyle(c);
    return style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
  } catch {
    return false;
  }
}

// A candidate must look like a terminal IME sink, not like the page's search
// box or login field. Hidden/offscreen textareas are the conventional sink;
// visible fields only qualify with an explicit terminal-related class/id/name.
function isTerminalLikeCandidate(c: HTMLElement): boolean {
  const cls = typeof c.className === 'string' ? c.className.toLowerCase() : '';
  const id = (c.id || '').toLowerCase();
  const name = (c.getAttribute('name') || '').toLowerCase();
  if (/cursorinput|cursor-input|hidden-?input|ime-?input|fake-?input/.test(cls)) return true;
  if (id.includes('cursor') || name.includes('cursor')) return true;
  return c.tagName === 'TEXTAREA' && isOffscreen(c);
}

function usableKeyCandidate(c: HTMLElement): boolean {
  const type = (c.getAttribute('type') || '').toLowerCase();
  if (c.tagName === 'INPUT' && type && type !== 'text') return false;
  if ((c as any).disabled) return false;
  if ((c as any).readOnly) return false;
  if (c.getAttribute('aria-hidden') === 'true') return false;
  return isTerminalLikeCandidate(c);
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

function hasForeignTerminal(root: HTMLElement, self: HTMLElement): boolean {
  try {
    const nodes = root.querySelectorAll(TERMINAL_ROOT_SELECTOR);
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i] as HTMLElement;
      if (node === self || self.contains(node) || node.contains(self)) continue;
      return true;
    }
  } catch {}
  return false;
}

// Only fields inside the terminal's own panel are considered. The search stops
// before the page body, another terminal root or a split-pane container, so a
// unique unrelated input elsewhere on the page can never be selected.
function findPanelRoot(el: HTMLElement): HTMLElement | null {
  let box = el.parentElement;
  let chosen: HTMLElement | null = null;
  for (let i = 0; i < 4 && box; i++) {
    if (box === document.body || box === document.documentElement) break;
    if (hasForeignTerminal(box, el)) break;
    chosen = box;
    let hasCandidates = false;
    try {
      hasCandidates = box.querySelectorAll(KEY_INPUT_SELECTOR).length > 0;
    } catch {}
    if (hasCandidates) break;
    box = box.parentElement;
  }
  return chosen;
}

function findCanvasKeyTarget(el: HTMLElement): HTMLElement {
  const panel = findPanelRoot(el);
  if (panel) {
    let cands: HTMLElement[] = [];
    try {
      cands = Array.from(panel.querySelectorAll(KEY_INPUT_SELECTOR)) as HTMLElement[];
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
  }
  // A screen is only its own keyboard target when the page made it focusable;
  // otherwise guessing would send keys to an unfocused element.
  if (el.tagName === 'X-SCREEN' && (el.hasAttribute('tabindex') || el.isContentEditable || document.activeElement === el)) {
    return el;
  }
  throw new Error('INPUT_AMBIGUOUS: no input field could be bound inside this terminal panel; refusing to send keystrokes to the page.');
}

export function syntheticKeyInput(el: HTMLElement, data: string) {
  if (data.length > MAX_INPUT_CHARS) {
    throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
  }
  return syntheticKeyInputTo(findCanvasKeyTarget(el), data);
}

/** True when the element is a field that may receive synthesized text. */
export function isTextInputTarget(target: HTMLElement): boolean {
  const type = (target.getAttribute('type') || '').toLowerCase();
  const blocked = () => (target as any).disabled || (target as any).readOnly || target.getAttribute('aria-hidden') === 'true';
  try {
    if (target instanceof HTMLInputElement) {
      return (!type || ['text', 'search', 'tel', 'url', 'email'].includes(type)) && !blocked();
    }
    if (target instanceof HTMLTextAreaElement) return !blocked();
  } catch {
    return false;
  }
  return target.isContentEditable && !blocked();
}

function typeCharacter(target: HTMLElement, ch: string, isField: boolean): void {
  const c = ch.codePointAt(0) || 0;
  let vk = c;
  if (ch >= 'a' && ch <= 'z') vk = c - 32;
  else if (ch >= 'A' && ch <= 'Z') vk = c;
  else if (ch >= '0' && ch <= '9') vk = c;
  else if (ch === ' ') vk = 32;
  else if (VK_BY_CHAR[ch]) vk = VK_BY_CHAR[ch];
  const shift = /[A-Z~!@#$%^&*()_+{}|:"<>?]/.test(ch);
  const init: KeyboardEventInit = { key: ch, code: codeForChar(ch), shiftKey: shift };
  const keydownAccepted = fireCanvasKey(target, 'keydown', init, vk, 0);
  // A canceled keypress means the page consumed the character itself; do not
  // also write it into value / emit an input event.
  const keypressAccepted = keydownAccepted ? fireCanvasKey(target, 'keypress', init, c, c) : false;
  if (keydownAccepted && keypressAccepted) {
    // Mirror what a real keystroke does to a focused text field: terminals that
    // read the hidden textarea (hterm-style / IME harnesses / input-event
    // listeners) depend on value + input event.
    try {
      if (isField) (target as HTMLTextAreaElement | HTMLInputElement).value += ch;
    } catch {}
    try {
      target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ch }));
    } catch {}
  }
  fireCanvasKey(target, 'keyup', init, vk, 0);
}

function prepareTarget(target: HTMLElement): void {
  try {
    target.focus({ preventScroll: true });
  } catch {}
  try {
    target.dispatchEvent(new FocusEvent('focus'));
  } catch {}
}

/**
 * Send the data to one explicitly bound field (manual binding). The field is
 * validated here: a password box, hidden node, disabled or read-only control
 * must never receive synthesized keystrokes.
 */
export function syntheticKeyInputTo(target: HTMLElement, data: string) {
  if (data.length > MAX_INPUT_CHARS) {
    throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
  }
  const isField = (() => {
    try {
      return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
    } catch {
      return false;
    }
  })();
  if (!isTextInputTarget(target)) {
    throw new Error(
      'INPUT_AMBIGUOUS: the bound input field cannot accept text (hidden, disabled, read-only or password). Bind another field in the extension popup.'
    );
  }
  prepareTarget(target);
  for (const a of toDomActions(data)) {
    if (a.kind === 'text') {
      for (const ch of Array.from(a.data)) typeCharacter(target, ch, isField);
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

export interface WireAction {
  type: 'text';
  text: string;
}
export interface WireKeyAction {
  type: 'key';
  key: string;
}
export type InputAction = WireAction | WireKeyAction;

/**
 * Structured actions keep text and key boundaries intact: a literal ESC inside
 * a text action is never re-parsed as the start of an arrow/function sequence.
 */
export function syntheticActionsTo(target: HTMLElement, actions: InputAction[]) {
  const chars = actions.reduce((n, a) => n + (a.type === 'text' ? a.text.length : 0), 0);
  if (chars > MAX_INPUT_CHARS) {
    throw new Error(`INPUT_TOO_LARGE: refusing to synthesize more than ${MAX_INPUT_CHARS} characters in one call.`);
  }
  // Resolve every named key before dispatching anything, so an unknown key
  // cannot leave a partially delivered batch.
  const infos = actions.map((a) => (a.type === 'key' ? namedKeyInfo(a.key) : null));
  if (infos.some((info, i) => actions[i].type === 'key' && !info)) {
    const bad = actions.find((a, i) => a.type === 'key' && !infos[i]);
    throw new Error(`INPUT_AMBIGUOUS: unknown key "${(bad as WireKeyAction).key}"`);
  }
  if (!isTextInputTarget(target)) {
    throw new Error(
      'INPUT_AMBIGUOUS: the bound input field cannot accept text (hidden, disabled, read-only or password). Bind another field in the extension popup.'
    );
  }
  const isField = (() => {
    try {
      return target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement;
    } catch {
      return false;
    }
  })();
  prepareTarget(target);
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    if (a.type === 'text') {
      for (const ch of Array.from(a.text)) typeCharacter(target, ch, isField);
      continue;
    }
    const info = infos[i]!;
    const init: KeyboardEventInit = { key: info.key, code: info.code, ctrlKey: !!info.ctrlKey };
    const accepted = fireCanvasKey(target, 'keydown', init, info.keyCode, 0);
    if (accepted && info.key === 'Enter') fireCanvasKey(target, 'keypress', init, 13, 13);
    else if (accepted && !info.ctrlKey && info.key.length === 1) {
      const code = info.key.charCodeAt(0);
      fireCanvasKey(target, 'keypress', init, code, code);
    }
    fireCanvasKey(target, 'keyup', init, info.keyCode, 0);
  }
  return { ok: true, mode: 'keys', via: target.tagName + (isField ? '' : ':nonfield') };
}

export function syntheticActions(el: HTMLElement, actions: InputAction[]) {
  return syntheticActionsTo(findCanvasKeyTarget(el), actions);
}
