import {
  extractOutput,
  isRunId,
  locateMarkers,
  newRunId,
  physicalLines,
  type MarkerSet,
  type PhysicalLine,
} from './marker.js';
import { CommandTooLongError, buildPosixCommand } from './profiles/posix.js';
import { buildPowerShellCommand } from './profiles/powershell.js';

export interface RunnerSnapshot {
  mode?: string;
  text: string;
  lines?: PhysicalLine[];
  cols?: number;
  rows?: number;
  altScreen?: boolean;
  /** normal | alternate | unknown (unknown must not be treated as normal) */
  screen?: string;
  cursor?: { x: number; y: number } | null;
}

export interface RunnerDeps {
  snapshot(view: { scrollback: boolean; view?: 'viewport' | 'tail' | 'history' }, timeoutMs: number): Promise<RunnerSnapshot>;
  send(data: string, timeoutMs: number): Promise<unknown>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export type Delivery = 'not_sent' | 'dispatched' | 'unknown';
export type TimeoutPolicy = 'report' | 'interrupt';

export interface RunOptions {
  command: string;
  timeoutMs: number;
  /** Command environment used to wrap and complete the run (default posix). */
  profile?: 'posix' | 'powershell';
  /** normalized (default) trims trailing whitespace; raw keeps it. */
  outputMode?: 'normalized' | 'raw';
  /** What to do when the completion record did not arrive in time. */
  onTimeout?: TimeoutPolicy;
  runId?: string;
  pollMs?: number;
  maxOutputChars?: number;
  maxCommandBytes?: number;
  /** Called once, right after the keystrokes were accepted for delivery. */
  onDispatched?: () => void;
}

export interface RunResult {
  run_id: string;
  ok: boolean;
  /** Command environment that wrapped this run. */
  profile: 'posix' | 'powershell';
  /** Whether trailing whitespace was preserved in output. */
  output_mode: 'normalized' | 'raw';
  exit_code: number | null;
  /** PowerShell runs only: success state of the last statement ($?). */
  succeeded?: boolean;
  timed_out: boolean;
  truncated: boolean;
  truncated_reason?: string;
  output: string;
  output_source: 'command' | 'screen_tail';
  delivery: Delivery;
  interrupted: boolean;
  error_code?: string;
  message?: string;
}

const PRE_ALT_SCREEN =
  'ALT_SCREEN: the session is on the alternate screen (a full-screen program such as vim/less/top is open). Exit it with send_input first, then retry.';
const TAIL_LINES = 25;
const SEND_TIMEOUT_MS = 10000;
const SNAPSHOT_TIMEOUT_MS = 5000;
const BACKFILL_TIMEOUT_MS = 4000;
const INTERRUPT_TIMEOUT_MS = 3000;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const errText = (e: unknown) => String((e as any)?.message || e);

// Errors the page hook can only raise before dispatching. They must keep
// delivery=not_sent and their original code instead of becoming "unknown".
const PRE_SEND_CODES = new Set(['READ_ONLY', 'INPUT_AMBIGUOUS', 'INPUT_TOO_LARGE', 'STALE_SESSION']);

function errorCodeOf(message: string): string | null {
  const m = /^([A-Z][A-Z0-9_]{2,40})(?::|\b)/.exec(message.trim());
  return m ? m[1] : null;
}

/** Returns the pre-dispatch error code when the send never started. */
export function preSendErrorCode(message: string): string | null {
  const code = errorCodeOf(message);
  return code && PRE_SEND_CODES.has(code) ? code : null;
}

function tailOf(snapshot: RunnerSnapshot | null): string {
  if (!snapshot) return '(screen not readable)';
  const lines = String(snapshot.text ?? '').split('\n');
  return lines.slice(Math.max(0, lines.length - TAIL_LINES)).join('\n');
}

/**
 * Run one command through an interactive shell and report a structured result.
 *
 * Invariants:
 *  - a command is dispatched at most once; nothing is ever resent;
 *  - `not_sent` / `dispatched` / `unknown` distinguish whether the terminal may
 *    have received the keystrokes;
 *  - the whole precheck + write + wait + backfill path shares one deadline;
 *  - Ctrl+C is only sent when the caller explicitly asked for it.
 */
export async function runShellCommand(opts: RunOptions, deps: RunnerDeps): Promise<RunResult> {
  const runId = opts.runId ?? newRunId();
  const profile = opts.profile === 'powershell' ? 'powershell' : 'posix';
  const outputMode = opts.outputMode === 'raw' ? 'raw' : 'normalized';
  const result: RunResult = {
    run_id: runId,
    ok: false,
    profile,
    output_mode: outputMode,
    exit_code: null,
    timed_out: false,
    truncated: false,
    output: '',
    output_source: 'command',
    delivery: 'not_sent',
    interrupted: false,
  };

  if (!isRunId(runId)) {
    return { ...result, error_code: 'INVALID_RUN_ID', message: `run_id "${runId}" must be 8-64 lowercase hex characters.` };
  }

  let line: string;
  try {
    line =
      profile === 'powershell'
        ? buildPowerShellCommand(runId, opts.command, { maxCommandBytes: opts.maxCommandBytes }).line
        : buildPosixCommand(runId, opts.command, { maxCommandBytes: opts.maxCommandBytes }).line;
  } catch (e) {
    if (e instanceof CommandTooLongError) {
      return { ...result, error_code: 'COMMAND_TOO_LONG', message: e.message };
    }
    throw e;
  }

  const timeoutMs = Math.max(1, opts.timeoutMs);
  const deadline = deps.now() + timeoutMs;
  const remaining = () => deadline - deps.now();
  // Every hop is bounded by both its own cap and the caller's remaining budget;
  // once the budget is gone no extra backfill is started.
  const hopTimeout = (cap: number) => Math.max(1, Math.min(cap, remaining()));

  // ---- precheck: never write into a full-screen program -------------------
  let pre: RunnerSnapshot;
  try {
    pre = await deps.snapshot({ scrollback: false, view: 'viewport' }, hopTimeout(SNAPSHOT_TIMEOUT_MS));
  } catch (e) {
    return { ...result, error_code: 'SNAPSHOT_FAILED', message: errText(e) };
  }
  if (pre.altScreen || pre.screen === 'alternate') return { ...result, error_code: 'ALT_SCREEN', message: PRE_ALT_SCREEN };
  if (remaining() <= 0) {
    return {
      ...result,
      timed_out: true,
      error_code: 'TIMEOUT',
      message: `Timed out after ${timeoutMs}ms before the command was sent.`,
    };
  }

  // ---- dispatch (exactly once) -------------------------------------------
  // The deadline is checked above, but a write that has started is never cut
  // off: aborting mid-line would leave a partial command in the terminal. The
  // remaining budget only limits how long we wait for the result.
  try {
    await deps.send(line + '\r', SEND_TIMEOUT_MS);
  } catch (e) {
    const message = errText(e);
    const code = errorCodeOf(message);
    if (code && PRE_SEND_CODES.has(code)) {
      return { ...result, delivery: 'not_sent', error_code: code, message };
    }
    return {
      ...result,
      delivery: 'unknown',
      error_code: 'DELIVERY_UNKNOWN',
      message: `The input could not be confirmed as delivered: ${message}. The command may or may not be running; verify the screen before retrying.`,
    };
  }
  const delivery: Delivery = 'dispatched';
  opts.onDispatched?.();

  const trySnapshot = async (
    scrollback: boolean,
    timeoutMs: number,
    view?: 'viewport' | 'tail' | 'history'
  ): Promise<RunnerSnapshot | null> => {
    try {
      return await deps.snapshot({ scrollback, ...(view ? { view } : {}) }, timeoutMs);
    } catch {
      return null;
    }
  };

  const fromMarkers = (frame: RunnerSnapshot, markers: MarkerSet): RunResult => {
    const lines = physicalLines(frame);
    if (markers.err) {
      if (markers.err.kind === 'EXCEPTION') {
        return {
          ...result,
          delivery,
          error_code: 'POWERSHELL_EXCEPTION',
          message:
            'The PowerShell command threw a terminating error; earlier statements may already have run. Verify the screen before retrying.',
        };
      }
      return {
        ...result,
        delivery,
        error_code: 'DECODE_FAILED',
        message: `The shell could not decode the command (${markers.err.kind}); nothing was executed. Check that base64 is available in this shell.`,
      };
    }
    // Callers only invoke this with a completion record present.
    const ps = markers.psEnd;
    const span = ps ?? markers.end!;
    const extracted = extractOutput(lines, markers.begin, span, {
      maxChars: opts.maxOutputChars ?? 60000,
      preserveTrailingWhitespace: outputMode === 'raw',
    });
    return {
      ...result,
      ok: true,
      ...(ps ? { succeeded: ps.succeeded } : {}),
      exit_code: ps ? ps.code : markers.end!.code,
      output: extracted.output,
      truncated: extracted.truncated,
      ...(extracted.reason ? { truncated_reason: extracted.reason } : {}),
      delivery,
    };
  };

  const settle = async (markers: MarkerSet, frame: RunnerSnapshot, allowHistory: boolean): Promise<RunResult | null> => {
    if (markers.err) return fromMarkers(frame, markers);
    if (!markers.end && !markers.psEnd) return null;
    if (markers.begin) return fromMarkers(frame, markers);
    // BEGIN is outside the viewport: one bounded history read before declaring
    // the output unattributable.
    if (allowHistory) {
      if (remaining() > 0) {
        const full = await trySnapshot(true, hopTimeout(BACKFILL_TIMEOUT_MS));
        if (full) {
          const fullMarkers = locateMarkers(physicalLines(full), runId);
          if (fullMarkers.end || fullMarkers.psEnd) return fromMarkers(full, fullMarkers);
        }
      }
    }
    return {
      ...result,
      ok: true,
      ...(markers.psEnd ? { succeeded: markers.psEnd.succeeded } : {}),
      exit_code: markers.end ? markers.end.code : markers.psEnd!.code,
      truncated: true,
      truncated_reason: 'BEGIN_MISSING',
      delivery,
    };
  };

  // ---- wait for the completion record ------------------------------------
  const pollMs = clamp(opts.pollMs ?? 150, 20, 2000);
  let last: RunnerSnapshot | null = pre;
  let consecutiveErrors = 0;
  for (;;) {
    let frame: RunnerSnapshot | null = null;
    try {
      // Read the tail, not the user's viewport: a user scrolling up while the
      // command runs must not hide the completion record.
      frame = await deps.snapshot({ scrollback: false, view: 'tail' }, hopTimeout(SNAPSHOT_TIMEOUT_MS));
      consecutiveErrors = 0;
    } catch (e) {
      consecutiveErrors++;
      if (consecutiveErrors >= 3) {
        return {
          ...result,
          delivery,
          error_code: 'SNAPSHOT_FAILED',
          message: `The session stopped answering while waiting for the result: ${errText(e)}`,
        };
      }
    }
    if (frame) {
      last = frame;
      const done = await settle(locateMarkers(physicalLines(frame), runId), frame, true);
      if (done) return done;
    }
    if (remaining() <= 0) break;
    await deps.sleep(Math.min(pollMs, Math.max(0, remaining())));
  }

  // ---- deadline reached: one bounded history check, then report ----------
  let full: RunnerSnapshot | null = null;
  if (remaining() > 0) full = await trySnapshot(true, hopTimeout(BACKFILL_TIMEOUT_MS));
  if (full) {
    const done = await settle(locateMarkers(physicalLines(full), runId), full, false);
    if (done) return done;
    if (full.text) last = full;
  }

  let interrupted = false;
  if (opts.onTimeout === 'interrupt') {
    try {
      await deps.send('\x03', INTERRUPT_TIMEOUT_MS);
      interrupted = true;
    } catch {
      interrupted = false;
    }
    await deps.sleep(150);
    const after = await trySnapshot(false, hopTimeout(INTERRUPT_TIMEOUT_MS), 'tail');
    if (after) {
      const done = await settle(locateMarkers(physicalLines(after), runId), after, true);
      if (done) return { ...done, interrupted };
      last = after;
    }
  }

  return {
    ...result,
    timed_out: true,
    truncated: true,
    truncated_reason: 'TIMEOUT',
    output: tailOf(last),
    output_source: 'screen_tail',
    delivery,
    interrupted,
    error_code: 'TIMEOUT',
    message:
      `Timed out after ${timeoutMs}ms. ` +
      (interrupted
        ? 'Sent Ctrl+C once. The command may still have side effects; verify the screen before retrying.'
        : 'No interrupt was sent (on_timeout="report"). Use read_screen to inspect the session, then send_input with keys ["ctrl+c"] if needed.'),
  };
}
