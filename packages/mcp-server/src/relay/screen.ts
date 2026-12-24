// ANSI painter for the loopback SSH relay. The web terminal stays the source of
// truth; this only mirrors text and cursor position, never colors or mouse
// state. Keeping it pure makes the diff logic testable without a browser.

export interface ScreenFrame {
  lines: string[];
  rows: number;
  cols: number;
  cursor: { x: number; y: number } | null;
}

const ALT_SCREEN_ON = '\x1b[?1049h';
const ALT_SCREEN_OFF = '\x1b[?1049l';
const AUTOWRAP_OFF = '\x1b[?7l';
const AUTOWRAP_ON = '\x1b[?7h';
const CURSOR_SHOW = '\x1b[?25h';
const CURSOR_HIDE = '\x1b[?25l';

/**
 * Terminal buffers can hold escape/interrupt characters pasted into the web
 * terminal, so every mirrored line is stripped of C0/C1 controls before it is
 * written to the local terminal.
 */
export function sanitizeLine(text: string): string {
  return text
    .replace(/\t/g, '    ')
    .replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g, '');
}

export class ScreenPainter {
  private prev: string[] = [];
  private cursor = '';
  private started = false;

  /** Alternate screen + no autowrap so long web rows clip instead of wrapping. */
  start(): string {
    this.started = true;
    this.prev = [];
    this.cursor = '';
    return ALT_SCREEN_ON + AUTOWRAP_OFF + '\x1b[2J\x1b[H';
  }

  /** Force every row to be rewritten on the next render (resize, repaint). */
  invalidate(): void {
    this.prev = [];
    this.cursor = '';
  }

  render(frame: ScreenFrame): string {
    // A frame is never dropped: the first render also performs start().
    let out = this.started ? '' : this.start();
    const rows = Math.max(1, Math.floor(frame.rows) || frame.lines.length || 1);
    // A viewport snapshot can include wrapped-lookback rows above the viewport;
    // only the last `rows` lines are actually visible.
    const source = frame.lines.length > rows ? frame.lines.slice(-rows) : frame.lines;
    let wrote = false;
    for (let i = 0; i < rows; i++) {
      const text = sanitizeLine(source[i] ?? '');
      if (text === (this.prev[i] ?? '')) continue;
      out += `\x1b[${i + 1};1H\x1b[2K` + text;
      this.prev[i] = text;
      wrote = true;
    }
    while (this.prev.length > rows) {
      const i = this.prev.length - 1;
      if (this.prev[i]) {
        out += `\x1b[${i + 1};1H\x1b[2K`;
        wrote = true;
      }
      this.prev.pop();
    }
    const cursor = this.position(frame.cursor, rows);
    // Writes move the cursor, so it is re-placed even when the target cell did
    // not change since the previous frame.
    if (cursor !== this.cursor || wrote) {
      out += cursor;
      this.cursor = cursor;
    }
    return out;
  }

  stop(): string {
    this.started = false;
    this.prev = [];
    this.cursor = '';
    return AUTOWRAP_ON + CURSOR_SHOW + ALT_SCREEN_OFF;
  }

  private position(cursor: { x: number; y: number } | null, rows: number): string {
    if (!cursor) return CURSOR_HIDE;
    const y = Math.min(Math.max(0, Math.floor(cursor.y)), rows - 1);
    const x = Math.max(0, Math.floor(cursor.x));
    return CURSOR_SHOW + `\x1b[${y + 1};${x + 1}H`;
  }
}
