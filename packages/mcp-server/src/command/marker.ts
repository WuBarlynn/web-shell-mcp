import crypto from 'node:crypto';

/**
 * Command result markers.
 *
 * A run prints three kinds of records around the command output:
 *
 *   WSM:<runId>:B!            the shell decoded the command and started it
 *   ...command output...
 *   WSM:<runId>:E:<code>!     <code> is the command's exit status (POSIX 0-255)
 *   WSM:<runId>:ERR:<kind>!   the wrapper itself failed (e.g. DECODE)
 *
 * Records are matched as whole strings, so a half-written status (``E:1`` that
 * will become ``E:123``) never completes a run, and a stale record from an
 * earlier run has a different runId and is ignored.
 *
 * Terminals that soft-wrap long lines split a record across several physical
 * rows. Callers pass physical rows plus a ``wrapped`` flag (xterm ``isWrapped``)
 * and the matcher only joins rows that are known continuations. Renderers that
 * cannot report wrapping pass ``wrapped: null``; for those, a bounded local join
 * is attempted instead (see ``maxJoinLines``).
 */

export interface PhysicalLine {
  text: string;
  /**
   * true  - continuation of the previous physical row (soft wrap)
   * false - hard line break
   * null  - renderer cannot tell (canvas / hterm / DOM fallback)
   */
  wrapped?: boolean | null;
}

export interface RecordSpan {
  /** Index into the PhysicalLine[] given to locateMarkers. */
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

export interface EndMarker extends RecordSpan {
  code: number;
}

export interface ErrMarker extends RecordSpan {
  kind: string;
}

/**
 * Completion record printed by the PowerShell wrapper:
 *
 *   WSM:<runId>:P:<1|0>:<native-exit-code-or-empty>!
 *
 * `1`/`0` is the success state of the last statement ($?), the optional number
 * is only present when the run actually started a native process and therefore
 * has an attributable $LASTEXITCODE. Cmdlet-only runs report no exit code
 * instead of a made-up zero.
 */
export interface PowerShellEnd extends RecordSpan {
  succeeded: boolean;
  code: number | null;
}

export interface MarkerSet {
  begin: RecordSpan | null;
  end: EndMarker | null;
  err: ErrMarker | null;
  /** PowerShell profile completion record (absent for POSIX runs). */
  psEnd?: PowerShellEnd | null;
}

export interface LocateLimits {
  /** Only the last N physical lines are scanned. */
  maxScanLines?: number;
  /** Only the last N characters are scanned. */
  maxScanChars?: number;
  /** A single record may span at most this many physical rows. */
  maxJoinLines?: number;
}

export interface ExtractLimits {
  /** Maximum output characters kept; the tail is preserved. */
  maxChars?: number;
  /**
   * Keep user trailing whitespace. Only the single separator newline printed by
   * the wrapper before the END record is removed; terminal rendering still
   * cannot guarantee the original stdout bytes.
   */
  preserveTrailingWhitespace?: boolean;
}

export interface ExtractResult {
  output: string;
  truncated: boolean;
  reason?: 'BEGIN_MISSING' | 'OUTPUT_TOO_LONG';
}

const DEFAULT_LIMITS = {
  maxScanLines: 4000,
  maxScanChars: 1_000_000,
  maxJoinLines: 8,
} as const;

const ID_RE = /^[0-9a-f]{8,64}$/;

export function newRunId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function isRunId(value: string): boolean {
  return typeof value === 'string' && ID_RE.test(value);
}

export function beginRecord(id: string): string {
  return `WSM:${id}:B!`;
}

export function endRecord(id: string, code: number): string {
  return `WSM:${id}:E:${code}!`;
}

export function errRecord(id: string, kind: string): string {
  return `WSM:${id}:ERR:${kind}!`;
}

/** Completion record for the PowerShell profile (see PowerShellEnd). */
export function psEndRecord(id: string, succeeded: boolean, code: number | null): string {
  return `WSM:${id}:P:${succeeded ? 1 : 0}:${code === null ? '' : code}!`;
}

/** Normalize a snapshot into physical lines, keeping known wrap metadata. */
export function physicalLines(snapshot: { text?: string; lines?: PhysicalLine[] }): PhysicalLine[] {
  if (Array.isArray(snapshot.lines) && snapshot.lines.length) {
    return snapshot.lines.map((l) => ({ text: String(l?.text ?? ''), wrapped: l?.wrapped ?? null }));
  }
  return String(snapshot.text ?? '')
    .split('\n')
    .map((text) => ({ text, wrapped: null }));
}

interface Flat {
  text: string;
  /** Relative line index -> start offset in `text`. */
  starts: number[];
  /** Absolute index of the first included physical line. */
  first: number;
  count: number;
}

function flattenWindow(lines: PhysicalLine[], maxLines: number, maxChars: number): Flat {
  let first = 0;
  if (lines.length > maxLines) first = lines.length - maxLines;
  // Shrink the window further when the tail alone exceeds the char budget.
  let chars = 0;
  for (let i = lines.length - 1; i >= first; i--) {
    chars += lines[i].text.length + 1;
    if (chars > maxChars) {
      first = i + 1;
      break;
    }
  }
  const starts: number[] = [];
  let text = '';
  let count = 0;
  for (let i = first; i < lines.length; i++) {
    starts.push(text.length);
    text += lines[i].text;
    count++;
  }
  return { text, starts, first, count };
}

/** First physical line whose text covers `offset` (empty lines are skipped). */
function lineAt(flat: Flat, offset: number): number {
  if (!flat.count) return 0;
  let lo = 0;
  let hi = flat.count - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (flat.starts[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  if (flat.starts[lo] > offset && lo > 0) lo--;
  // Collapse runs of empty lines that share the same start offset.
  while (lo + 1 < flat.count && flat.starts[lo + 1] === flat.starts[lo] && flat.starts[lo + 1] <= offset) lo++;
  return lo;
}

function spanAt(flat: Flat, offset: number, length: number): RecordSpan {
  const rel = lineAt(flat, offset);
  const endRel = lineAt(flat, offset + Math.max(0, length - 1));
  return {
    line: flat.first + rel,
    col: offset - flat.starts[rel],
    endLine: flat.first + endRel,
    endCol: offset + length - flat.starts[endRel],
  };
}

/**
 * True when [start, end) crosses a physical line boundary that is known to be a
 * hard break, or when it spans more rows than the join budget allows.
 */
function breaksTheRecord(lines: PhysicalLine[], flat: Flat, start: number, end: number, maxJoinLines: number): boolean {
  if (end <= start) return false;
  const a = lineAt(flat, start);
  const b = lineAt(flat, end - 1);
  if (b - a + 1 > maxJoinLines) return true;
  for (let k = a + 1; k <= b; k++) {
    const abs = flat.first + k;
    if (abs < lines.length && lines[abs].wrapped === false) return true;
  }
  return false;
}

function findLiteral(flat: Flat, lines: PhysicalLine[], needle: string, maxJoinLines: number): number {
  // Keep the LAST valid occurrence: when the same run id is seen twice (a mock
  // that reuses ids, or a re-rendered frame), the newest BEGIN pairs with the
  // newest END instead of mixing records from two occurrences.
  let best = -1;
  let from = 0;
  for (;;) {
    const at = flat.text.indexOf(needle, from);
    if (at < 0) return best;
    if (!breaksTheRecord(lines, flat, at, at + needle.length, maxJoinLines)) best = at;
    from = at + 1;
  }
}

function relativeEnd(
  lines: PhysicalLine[],
  flat: Flat,
  start: number,
  end: number,
  maxJoinLines: number
): RecordSpan | null {
  if (breaksTheRecord(lines, flat, start, end, maxJoinLines)) return null;
  return spanAt(flat, start, end - start);
}

function findEnd(
  flat: Flat,
  lines: PhysicalLine[],
  id: string,
  maxJoinLines: number,
  beginOffset: number
): EndMarker | null {
  const re = new RegExp(`WSM:${id}:E:(\\d{1,3})!`, 'g');
  let best: EndMarker | null = null;
  for (let m = re.exec(flat.text); m; m = re.exec(flat.text)) {
    const code = Number(m[1]);
    if (!Number.isInteger(code) || code < 0 || code > 255) continue;
    const at = m.index;
    if (beginOffset >= 0 && at < beginOffset) continue;
    const span = relativeEnd(lines, flat, at, at + m[0].length, maxJoinLines);
    if (!span) continue;
    best = { ...span, code };
  }
  return best;
}

function findErr(
  flat: Flat,
  lines: PhysicalLine[],
  id: string,
  maxJoinLines: number,
  beginOffset: number
): ErrMarker | null {
  const re = new RegExp(`WSM:${id}:ERR:([A-Z_]{1,16})!`, 'g');
  let best: ErrMarker | null = null;
  for (let m = re.exec(flat.text); m; m = re.exec(flat.text)) {
    const at = m.index;
    if (beginOffset >= 0 && at < beginOffset) continue;
    if (breaksTheRecord(lines, flat, at, at + m[0].length, maxJoinLines)) continue;
    const span = spanAt(flat, at, m[0].length);
    best = { ...span, kind: m[1] };
  }
  return best;
}

function findPsEnd(
  flat: Flat,
  lines: PhysicalLine[],
  id: string,
  maxJoinLines: number,
  beginOffset: number
): PowerShellEnd | null {
  const re = new RegExp(`WSM:${id}:P:([01]):(-?\\d{1,10})?!`, 'g');
  let best: PowerShellEnd | null = null;
  for (let m = re.exec(flat.text); m; m = re.exec(flat.text)) {
    const at = m.index;
    if (beginOffset >= 0 && at < beginOffset) continue;
    const span = relativeEnd(lines, flat, at, at + m[0].length, maxJoinLines);
    if (!span) continue;
    const code = m[2] === undefined ? null : Number(m[2]);
    if (code !== null && !Number.isSafeInteger(code)) continue;
    best = { ...span, succeeded: m[1] === '1', code };
  }
  return best;
}

export function locateMarkers(lines: PhysicalLine[], id: string, limits: LocateLimits = {}): MarkerSet {
  if (!isRunId(id)) return { begin: null, end: null, err: null, psEnd: null };
  const cfg = { ...DEFAULT_LIMITS, ...limits };
  const flat = flattenWindow(lines, cfg.maxScanLines, cfg.maxScanChars);
  if (!flat.text) return { begin: null, end: null, err: null, psEnd: null };
  const beginOffset = findLiteral(flat, lines, beginRecord(id), cfg.maxJoinLines);
  return {
    begin: beginOffset >= 0 ? spanAt(flat, beginOffset, beginRecord(id).length) : null,
    end: findEnd(flat, lines, id, cfg.maxJoinLines, beginOffset),
    err: findErr(flat, lines, id, cfg.maxJoinLines, beginOffset),
    psEnd: findPsEnd(flat, lines, id, cfg.maxJoinLines, beginOffset),
  };
}

/**
 * Extract the command output that sits strictly between the BEGIN and END
 * records. Only rows known to be soft-wrapped are joined; unknown wrapping keeps
 * the physical line breaks. A missing BEGIN yields `truncated` with no output
 * instead of guessing which screen text belonged to the run.
 */
export function extractOutput(
  lines: PhysicalLine[],
  begin: RecordSpan | null,
  end: RecordSpan,
  limits: ExtractLimits = {}
): ExtractResult {
  if (!begin) return { output: '', truncated: true, reason: 'BEGIN_MISSING' };
  if (begin.endLine > end.line || (begin.endLine === end.line && begin.endCol > end.col)) {
    return { output: '', truncated: true, reason: 'BEGIN_MISSING' };
  }
  let out = '';
  let li = begin.endLine;
  let col = begin.endCol;
  while (li < lines.length) {
    const text = lines[li]?.text ?? '';
    const stop = li === end.line ? Math.min(end.col, text.length) : text.length;
    if (stop > col) out += text.slice(col, stop);
    if (li === end.line) break;
    const next = lines[li + 1];
    if (!(next && next.wrapped === true)) out += '\n';
    li++;
    col = 0;
  }
  // The wrapper prints BEGIN on its own line; drop that one separator.
  if (out.startsWith('\n')) out = out.slice(1);
  if (limits.preserveTrailingWhitespace) {
    // Remove only the wrapper's separator newline before the END record; a
    // newline that belongs to the command output stays.
    if (out.endsWith('\n')) out = out.slice(0, -1);
  } else {
    out = out.replace(/\s+$/, '');
  }

  const maxChars = limits.maxChars ?? 60000;
  if (out.length > maxChars) {
    return {
      output: '...(earlier output truncated)...\n' + out.slice(-maxChars),
      truncated: true,
      reason: 'OUTPUT_TOO_LONG',
    };
  }
  return { output: out, truncated: false };
}
