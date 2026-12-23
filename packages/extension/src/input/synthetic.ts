// Synthetic key input for terminals that have no xterm instance (canvas and
// hterm). Picks exactly one input sink inside the terminal's own panel and
// replays the data as keydown/keypress/keyup events; ambiguity is refused
// instead of guessing.
import { codeForChar, fireCanvasKey, MAX_INPUT_CHARS, toDomActions, VK_BY_CHAR } from './keys';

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
  try {
    target.focus({ preventScroll: true });
  } catch {}
  try {
    target.dispatchEvent(new FocusEvent('focus'));
  } catch {}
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
