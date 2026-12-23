import { beginRecord, errRecord, endRecord, isRunId } from '../marker.js';

/**
 * POSIX shell profile: send an arbitrary (possibly multi-line) command as one
 * printable line, decode it in the current shell, run it in the current context
 * (cwd / variables are preserved) and print unambiguous BEGIN / END records.
 *
 * The echoed command line deliberately never contains a complete record: the
 * record text is assembled at runtime from a prefix variable plus printf format
 * strings, so the terminal echo cannot be mistaken for a result.
 *
 * Decoding happens before anything is executed. When the decoder is missing or
 * rejects the payload only an ERR record is printed; no partial command runs.
 */

export interface PosixBuildOptions {
  /** Maximum decoded command size in UTF-8 bytes (default 48 KiB). */
  maxCommandBytes?: number;
  /** Maximum characters in the line sent to the terminal (default 70 KiB). */
  maxLineChars?: number;
}

export interface PosixCommand {
  id: string;
  line: string;
  bytes: number;
}

export class CommandTooLongError extends Error {
  readonly code = 'COMMAND_TOO_LONG';
  constructor(message: string) {
    super(message);
    this.name = 'CommandTooLongError';
  }
}

const DEFAULT_MAX_COMMAND_BYTES = 48 * 1024;
const DEFAULT_MAX_LINE_CHARS = 70 * 1024;

export function buildPosixCommand(id: string, command: string, opts: PosixBuildOptions = {}): PosixCommand {
  if (!isRunId(id)) throw new Error(`invalid run id "${id}"`);
  const bytes = Buffer.byteLength(command, 'utf8');
  const maxCommandBytes = opts.maxCommandBytes ?? DEFAULT_MAX_COMMAND_BYTES;
  if (bytes > maxCommandBytes) {
    throw new CommandTooLongError(
      `COMMAND_TOO_LONG: the command is ${bytes} bytes after UTF-8 encoding; the limit is ${maxCommandBytes}. Send a script to a file first or raise the limit.`
    );
  }
  const b64 = Buffer.from(command, 'utf8').toString('base64');
  const v = `__wsm_${id.slice(0, 8)}`;
  const prefix = `WSM:${id}:`;

  // Keep in sync with tests/unit/posix.test.mjs and the page mocks in scripts/.
  const line =
    `${v}_p=${prefix}; ` +
    `${v}_c=$(printf %s '${b64}' | base64 -d); ` +
    `${v}_d=$?; ` +
    `if [ $${v}_d -ne 0 ]; then printf '%sERR:DECODE!\\n' "$${v}_p"; ` +
    `else printf '%sB!\\n' "$${v}_p"; ` +
    `eval "$${v}_c" && ${v}_s=0 || ${v}_s=$?; ` +
    `printf '\\n%sE:%s!\\n' "$${v}_p" "$${v}_s"; fi; ` +
    `unset ${v}_p ${v}_c ${v}_d ${v}_s`;

  const maxLineChars = opts.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  if (line.length > maxLineChars) {
    throw new CommandTooLongError(
      `COMMAND_TOO_LONG: the encoded command line is ${line.length} characters; the limit is ${maxLineChars}.`
    );
  }
  return { id, line, bytes };
}

/**
 * Parse a line produced by buildPosixCommand. Used by the offline tests and the
 * simulated shells in scripts/ so those mocks decode exactly what the server
 * sends instead of re-implementing the wrapper grammar.
 */
export function parsePosixCommand(line: string): { id: string; command: string } | null {
  const m =
    /^__wsm_[0-9a-f]{8}_p=WSM:([0-9a-f]{8,64}):; __wsm_[0-9a-f]{8}_c=\$\(printf %s '([A-Za-z0-9+/=]*)' \| base64 -d\);/.exec(
      line
    );
  if (!m) return null;
  try {
    return { id: m[1], command: Buffer.from(m[2], 'base64').toString('utf8') };
  } catch {
    return null;
  }
}

/** Records a POSIXish shell would print for a successfully started command. */
export function posixRecords(id: string, exitCode: number): { begin: string; end: string } {
  return { begin: beginRecord(id), end: endRecord(id, exitCode) };
}

/** Record printed when the wrapper cannot decode the payload. */
export function posixDecodeFailure(id: string): string {
  return errRecord(id, 'DECODE');
}
