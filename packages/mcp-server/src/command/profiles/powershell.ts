import { isRunId } from '../marker.js';
import { CommandTooLongError } from './posix.js';

/**
 * PowerShell profile (PowerShell 7 and Windows PowerShell 5.1): send an
 * arbitrary command as one printable line, decode it into a string, run it in
 * the current session and print explicit BEGIN / completion records.
 *
 * Differences from the POSIX profile:
 *  - the completion record carries the statement success state ($?) and, only
 *    when a native process actually ran, that process's $LASTEXITCODE. A run
 *    made of cmdlets therefore reports no numeric exit code instead of inventing
 *    zero, and a non-zero native code is not mistaken for a wrapper failure;
 *  - $LASTEXITCODE is cleared before the command (and the previous value
 *    restored when nothing native ran) so a stale code from earlier work cannot
 *    be attributed to this run;
 *  - a terminating exception ends the run with an ERR:EXCEPTION record: part of
 *    the command may already have executed, so callers must verify the screen.
 */

export interface PowerShellBuildOptions {
  /** Maximum decoded command size in UTF-8 bytes (default 48 KiB). */
  maxCommandBytes?: number;
  /** Maximum characters in the line sent to the terminal (default 70 KiB). */
  maxLineChars?: number;
}

export interface PowerShellCommand {
  id: string;
  line: string;
  bytes: number;
}

const DEFAULT_MAX_COMMAND_BYTES = 48 * 1024;
const DEFAULT_MAX_LINE_CHARS = 70 * 1024;

export function buildPowerShellCommand(
  id: string,
  command: string,
  opts: PowerShellBuildOptions = {}
): PowerShellCommand {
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

  // Every record is assembled at runtime from the prefix variable plus separate
  // literals, so the echoed command line never contains a complete record.
  const line =
    `$${v}_p='${prefix}'; ` +
    `$${v}_c=''; ` +
    `$${v}_k=$true; ` +
    `try { $${v}_c=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')) } catch { $${v}_k=$false }; ` +
    `if (-not $${v}_k) { Write-Output ($${v}_p+'ERR:DECODE!') } else { ` +
    `Write-Output ($${v}_p+'B!'); ` +
    `$${v}_o=$global:LASTEXITCODE; ` +
    `$global:LASTEXITCODE=$null; ` +
    `$${v}_s=1; ` +
    `try { Invoke-Expression $${v}_c; if (-not $?) { $${v}_s=0 } } catch { $${v}_s=-1 }; ` +
    `$${v}_n=$global:LASTEXITCODE; ` +
    `$${v}_r=''; ` +
    `if ($null -ne $${v}_n) { $${v}_r=[string]$${v}_n } else { $global:LASTEXITCODE=$${v}_o }; ` +
    `if ($${v}_s -lt 0) { Write-Output ($${v}_p+'ERR:EXCEPTION!') } else { Write-Output ($${v}_p+'P:'+$${v}_s+':'+$${v}_r+'!') } }; ` +
    `Remove-Variable -Name ${v}_p,${v}_c,${v}_k,${v}_o,${v}_s,${v}_n,${v}_r -ErrorAction SilentlyContinue`;

  const maxLineChars = opts.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  if (line.length > maxLineChars) {
    throw new CommandTooLongError(
      `COMMAND_TOO_LONG: the encoded command line is ${line.length} characters; the limit is ${maxLineChars}.`
    );
  }
  return { id, line, bytes };
}

/**
 * Parse a line produced by buildPowerShellCommand. Used by the offline tests and
 * simulated sessions so mocks decode exactly what the server sends.
 */
export function parsePowerShellCommand(line: string): { id: string; command: string } | null {
  const m =
    /^\$__wsm_([0-9a-f]{8})_p='WSM:([0-9a-f]{8,64}):';[\s\S]*?FromBase64String\('([A-Za-z0-9+/=]*)'\)/.exec(
      line
    );
  if (!m || !m[2].startsWith(m[1])) return null;
  try {
    return { id: m[2], command: Buffer.from(m[3], 'base64').toString('utf8') };
  } catch {
    return null;
  }
}
