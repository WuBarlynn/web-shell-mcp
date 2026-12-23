// Synthetic key events. Used by the canvas/hterm input path (hidden input
// fields) and the xterm DOM fallback: control sequences become named keys and
// printable text becomes ordinary keydown/keypress pairs carrying keyCode.

export type DomAction = { kind: 'text'; data: string } | { kind: 'key'; key: string; keyCode: number; ctrlKey?: boolean };

export const MAX_INPUT_CHARS = 128 * 1024;

export function keyEv(type: string, init: KeyboardEventInit, keyCode: number): KeyboardEvent {
  const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  try {
    Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
    Object.defineProperty(ev, 'which', { get: () => keyCode });
  } catch {}
  return ev;
}

export function fireCanvasKey(target: HTMLElement, type: string, init: KeyboardEventInit, keyCode: number, charCode: number): boolean {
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

export function codeForChar(ch: string): string {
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
export const VK_BY_CHAR: Record<string, number> = {
  '-': 189, _: 189, '=': 187, '+': 187, '[': 219, '{': 219, ']': 221, '}': 221, '\\': 220, '|': 220,
  ';': 186, ':': 186, "'": 222, '"': 222, ',': 188, '<': 188, '.': 190, '>': 190, '/': 191, '?': 191,
  '`': 192, '~': 192, '!': 49, '@': 50, '#': 51, $: 52, '%': 53, '^': 54, '&': 55, '*': 56, '(': 57, ')': 48,
};

export interface NamedKeyInfo {
  key: string;
  code: string;
  keyCode: number;
  ctrlKey?: boolean;
  /** Bytes for the xterm instance channel. */
  bytes: string;
}

function fnKey(n: number, code: number, bytes: string): NamedKeyInfo {
  return { key: 'F' + n, code: 'F' + n, keyCode: code, bytes };
}

// Canonical named keys shared by the structured `actions` protocol. The legacy
// byte path still uses KEY_CODES on the server and ESC_SEQS below; these entries
// must stay in sync with both.
const NAMED_KEYS: Record<string, NamedKeyInfo> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, bytes: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, bytes: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9, bytes: '\t' },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27, bytes: '\x1b' },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27, bytes: '\x1b' },
  space: { key: ' ', code: 'Space', keyCode: 32, bytes: ' ' },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8, bytes: '\x7f' },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46, bytes: '\x1b[3~' },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45, bytes: '\x1b[2~' },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, bytes: '\x1b[A' },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, bytes: '\x1b[B' },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, bytes: '\x1b[C' },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37, bytes: '\x1b[D' },
  home: { key: 'Home', code: 'Home', keyCode: 36, bytes: '\x1b[H' },
  end: { key: 'End', code: 'End', keyCode: 35, bytes: '\x1b[F' },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33, bytes: '\x1b[5~' },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34, bytes: '\x1b[6~' },
  f1: fnKey(1, 112, '\x1bOP'),
  f2: fnKey(2, 113, '\x1bOQ'),
  f3: fnKey(3, 114, '\x1bOR'),
  f4: fnKey(4, 115, '\x1bOS'),
  f5: fnKey(5, 116, '\x1b[15~'),
  f6: fnKey(6, 117, '\x1b[17~'),
  f7: fnKey(7, 118, '\x1b[18~'),
  f8: fnKey(8, 119, '\x1b[19~'),
  f9: fnKey(9, 120, '\x1b[20~'),
  f10: fnKey(10, 121, '\x1b[21~'),
  f11: fnKey(11, 122, '\x1b[23~'),
  f12: fnKey(12, 123, '\x1b[24~'),
};

export function namedKeyInfo(token: string): NamedKeyInfo | null {
  const t = String(token || '').trim().toLowerCase();
  if (Object.hasOwn(NAMED_KEYS, t)) return NAMED_KEYS[t];
  const m = /^ctrl\+([a-z])$/.exec(t);
  if (m) {
    const ch = m[1];
    return {
      key: ch,
      code: 'Key' + ch.toUpperCase(),
      keyCode: 64 + ch.charCodeAt(0) - 96,
      ctrlKey: true,
      bytes: String.fromCharCode(ch.charCodeAt(0) - 96),
    };
  }
  return null;
}

export function namedKeyBytes(token: string): string | null {
  return namedKeyInfo(token)?.bytes ?? null;
}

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
  ['\x1bOP', 'F1', 112],
  ['\x1bOQ', 'F2', 113],
  ['\x1bOR', 'F3', 114],
  ['\x1bOS', 'F4', 115],
  ['\x1b[15~', 'F5', 116],
  ['\x1b[17~', 'F6', 117],
  ['\x1b[18~', 'F7', 118],
  ['\x1b[19~', 'F8', 119],
  ['\x1b[20~', 'F9', 120],
  ['\x1b[21~', 'F10', 121],
  ['\x1b[23~', 'F11', 122],
  ['\x1b[24~', 'F12', 123],
];

export function toDomActions(data: string): DomAction[] {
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
      // A single CRLF is one Enter from one physical key press; two explicit
      // Enters (CRCR / LFLF) stay two.
      if (ch === '\r' && data[i + 1] === '\n') i++;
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
