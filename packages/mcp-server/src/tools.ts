import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Bridge } from './bridge.js';
import { RegexService } from './regex.js';
import type { PhysicalLine } from './command/marker.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function text(t: string, isError = false): ToolResult {
  return isError ? { content: [{ type: 'text', text: t }], isError: true } : { content: [{ type: 'text', text: t }] };
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const tailLines = (s: string, n: number) => {
  const a = s.split('\n');
  return a.slice(Math.max(0, a.length - n)).join('\n');
};

interface Snap {
  mode: string;
  text: string;
  cols: number;
  rows: number;
  altScreen: boolean;
  screen?: string;
  cursor?: { x: number; y: number } | null;
  /** Physical rows plus known soft-wrap flags (newer page hooks). */
  lines?: PhysicalLine[];
  truncated?: boolean;
  truncatedReason?: string;
}

const KEY_CODES: Record<string, string> = {
  enter: '\r',
  return: '\r',
  tab: '\t',
  esc: '\x1b',
  escape: '\x1b',
  space: ' ',
  backspace: '\x7f',
  delete: '\x1b[3~',
  insert: '\x1b[2~',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  f1: '\x1bOP',
  f2: '\x1bOQ',
  f3: '\x1bOR',
  f4: '\x1bOS',
  f5: '\x1b[15~',
  f6: '\x1b[17~',
  f7: '\x1b[18~',
  f8: '\x1b[19~',
  f9: '\x1b[20~',
  f10: '\x1b[21~',
  f11: '\x1b[23~',
  f12: '\x1b[24~',
};

function mapKey(token: string): string {
  const t = token.trim().toLowerCase();
  // Object.hasOwn: inherited names such as "constructor" must not resolve to keys.
  if (Object.hasOwn(KEY_CODES, t)) return KEY_CODES[t];
  const m = /^ctrl\+([a-z])$/.exec(t);
  if (m) return String.fromCharCode(m[1].charCodeAt(0) - 96);
  throw new Error(
    `unknown key "${token}". Only named keys belong in "keys" (enter, tab, esc, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, f1..f12, ctrl+a..ctrl+z); put literal characters in "text".`
  );
}

const MAX_LITERAL_CHARS = 4096;
// Matches the page hook's per-call cap, so oversized writes fail before they
// reach the browser.
const MAX_SEND_CHARS = 128 * 1024;

/** Plain substring search over lines, keeping the newest match. */
function findLastLiteral(needle: string, lines: string[]): { line: string | null; index: number } {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes(needle)) return { line: lines[i], index: i };
  }
  return { line: null, index: -1 };
}

/**
 * Keep the tail of `text` within a UTF-8 byte budget without splitting a code
 * point, and start on a line boundary when the cut landed mid-line.
 */
function truncateUtf8Tail(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let cut = text.length;
  for (const ch of Array.from(text).reverse()) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    cut -= ch.length;
  }
  let out = text.slice(cut);
  if (cut > 0 && text[cut - 1] !== '\n') {
    const nl = out.indexOf('\n');
    out = nl >= 0 ? out.slice(nl + 1) : '';
  }
  return out || text.slice(cut);
}

export function registerTools(server: McpServer, bridge: Bridge): void {
  // Caller-supplied regexes are evaluated in a worker with a time budget so a
  // pathological pattern cannot block the MCP server.
  const regex = new RegexService();

  const snap = async (
    session: string,
    opts: { scrollback: boolean; view?: 'viewport' | 'tail' | 'history' },
    timeoutMs = 5000,
    verify = false,
  ): Promise<Snap> =>
    (await bridge.requestSession(
      session,
      'snapshot',
      { scrollback: opts.scrollback, ...(opts.view ? { view: opts.view } : {}) },
      timeoutMs,
      verify,
    )) as Snap;

  server.registerTool(
    'list_sessions',
    {
      title: 'List web terminal sessions',
      description:
        'List shell terminals currently present in connected browsers/tabs/iframes, e.g. web bastion host sessions. Supports xterm.js instances, xterm DOM fallbacks, canvas text terminals, hterm screens and manually bound DOM grids. Call this first to get session ids for the other tools. Each terminal reports confirmed=true only after the user confirmed it as a ready shell in the extension popup; run_command requires that confirmation.',
      inputSchema: {},
    },
    async () => {
      try {
        const sessions = await bridge.listSessions();
        if (bridge.clientCount === 0) {
          return text(
            'No browser is connected to the bridge. Checklist: (1) the MCP server is running (it listens on 127.0.0.1 using ~/.web-shell-mcp/config.json); (2) the "Web Shell MCP Bridge" extension is loaded in Chrome/Edge; (3) open the extension options page and save the port and token from ~/.web-shell-mcp/config.json; (4) a tab with the bastion shell is open. The bridge retries every 2s, so just retry list_sessions after fixing.',
            true
          );
        }
        if (!sessions.length) {
          return text(
            'A browser is connected, but no terminal was found in any open tab/frame (xterm, canvas, hterm or a manual binding). Open a web terminal (bastion) tab and retry; for pages without a recognizable terminal, use the extension popup to bind the output area manually.',
            true
          );
        }
        const lines = sessions.map(
          (s) =>
            `${s.session}\n  title: ${s.title || '(none)'}\n  url: ${s.url}\n  ${s.cols}x${s.rows}  mode=${s.mode}  screen=${s.screen}  alt_screen=${s.altScreen}  confirmed=${s.confirmed ? 'true' : 'false'}${s.visible ? '' : '  (hidden/zero-size)'}${s.warnings?.length ? `\n  warnings: ${s.warnings.join(', ')}` : ''}`
        );
        const partialNote = bridge.lastListPartial
          ? '\n\nWARNING: the listing is partial — at least one browser or frame did not answer in time. Terminals may be missing; retry before assuming a session disappeared.'
          : '';
        return text(
          `${sessions.length} terminal(s):\n\n${lines.join('\n')}${partialNote}\n\nUse read_screen / run_command / send_input / wait_for with one of these session ids.`
        );
      } catch (e: any) {
        return text(String(e?.message || e), true);
      }
    }
  );

  server.registerTool(
    'read_screen',
    {
      title: 'Read terminal screen',
      description:
        'Return the current text of a terminal session. By default only the visible screen; scrollback=true (or view="history") includes history (limited to the most recent 2000 rows; truncated=true means the start was dropped). view="tail" reads the end of the buffer even when the user scrolled up. max_lines keeps only the last N lines. Also reports cursor position and whether an alternate screen (vim/less/top) is active.',
      inputSchema: {
        session: z.string().describe('Opaque session handle from list_sessions (do not parse it; re-list after reloads)'),
        scrollback: z.boolean().optional().describe('Include scrollback history (default false = visible screen only)'),
        view: z
          .enum(['viewport', 'tail', 'history'])
          .optional()
          .describe('Rows to read: the user-visible viewport (default), the end of the buffer (tail), or bounded history. Do not pass a conflicting scrollback value'),
        max_lines: z
          .number()
          .int()
          .optional()
          .describe('Keep only the last N lines of the result; sets truncated=true when lines were dropped'),
        max_bytes: z
          .number()
          .int()
          .min(1)
          .max(2000000)
          .optional()
          .describe('Keep only the UTF-8 tail within this byte budget; sets truncated=true when text was dropped'),
      },
    },
    async (args) => {
      try {
        if (args.view && args.scrollback !== undefined && (args.view === 'history') !== !!args.scrollback) {
          return text(
            `view="${args.view}" conflicts with scrollback=${args.scrollback}. Pass either view or scrollback, not both.`,
            true
          );
        }
        const view = args.view;
        const includeScrollback = view ? view === 'history' : !!args.scrollback;
        const s = await snap(args.session, { scrollback: includeScrollback, view }, 5000, true);
        const maxLines = args.max_lines && args.max_lines > 0 ? args.max_lines : 0;
        const maxBytes = args.max_bytes && args.max_bytes > 0 ? args.max_bytes : 0;
        let body = s.text;
        let truncated = !!s.truncated;
        let truncatedReason = s.truncatedReason;
        if (maxLines) {
          const lines = body.split('\n');
          if (lines.length > maxLines) {
            body = lines.slice(-maxLines).join('\n');
            truncated = true;
            truncatedReason = 'MAX_LINES';
          }
        }
        if (maxBytes) {
          const cut = truncateUtf8Tail(body, maxBytes);
          if (cut !== body) {
            body = cut;
            truncated = true;
            truncatedReason = 'MAX_BYTES';
          }
        }
        const cursor = s.cursor ? `${s.cursor.y + 1},${s.cursor.x + 1}` : 'n/a';
        const screen = s.screen || (s.altScreen ? 'alternate' : 'unknown');
        const meta = `mode=${s.mode} cols=${s.cols} rows=${s.rows} screen=${screen} alt_screen=${s.altScreen} cursor=${cursor}${truncated ? ' truncated=true' : ''}${truncated ? ` truncated_reason=${truncatedReason || 'UNKNOWN'}` : ''}${maxLines ? ` max_lines=${maxLines}` : ''}${maxBytes ? ` max_bytes=${maxBytes}` : ''}`;
        return text(`${meta}\n---\n${body}`);
      } catch (e: any) {
        return text(String(e?.message || e), true);
      }
    }
  );

  server.registerTool(
    'run_command',
    {
      title: 'Run shell command',
      description:
        'Run a shell command in the session and return a JSON result: {run_id, profile, output_mode, ok, exit_code, timed_out, truncated, output, delivery, interrupted}. ' +
        'The target must be confirmed as a ready shell in the extension popup first; otherwise SHELL_UNCONFIRMED is returned. ' +
        'output_mode="normalized" (default) trims trailing whitespace; "raw" removes only the wrapper separator and keeps user trailing spaces/newlines (terminal rendering may still differ from stdout bytes). ' +
        'The command is base64-encoded into a one-line wrapper that prints explicit BEGIN/END markers, so multi-line commands, quotes and UTF-8 output are captured reliably. ' +
        'profile="posix" (default) needs a POSIX shell with base64 (bash/sh/dash/ash/zsh); profile="powershell" targets PowerShell 7 or Windows PowerShell 5.1 and additionally reports succeeded ($?) while exit_code stays null for cmdlet-only runs. ' +
        'The session must be at a normal prompt: alt_screen=true (vim/less/top) is refused. ' +
        'The wrapper runs inside the current shell, so the working directory and variables persist. ' +
        'On timeout the default on_timeout="report" leaves the command running and returns the last screen text; on_timeout="interrupt" additionally sends Ctrl+C once. ' +
        'A command is never resent automatically: if delivery or completion is uncertain, verify with read_screen first. ' +
        'Do not use for interactive password prompts or full-screen programs — use send_input + read_screen.',
      inputSchema: {
        session: z.string().describe('Opaque session handle from list_sessions'),
        command: z.string().describe('Shell command to run (single- or multi-line; executed via eval in the current shell)'),
        timeout_ms: z.number().int().optional().describe('How long to wait for completion, in milliseconds (default 30000, max 600000)'),
        profile: z
          .enum(['posix', 'powershell'])
          .optional()
          .describe('Command environment of the session: "posix" (default) or "powershell" (PowerShell 7 / Windows PowerShell 5.1)'),
        output_mode: z
          .enum(['normalized', 'raw'])
          .optional()
          .describe('"normalized" (default) trims trailing whitespace; "raw" keeps user trailing spaces/newlines and marks output_mode in the result'),
        on_timeout: z
          .enum(['report', 'interrupt'])
          .optional()
          .describe('"report" (default) only reports the timeout; "interrupt" also sends Ctrl+C once'),
      },
    },
    async (args) => {
      try {
        const timeoutMs = clamp(args.timeout_ms ?? 30000, 500, 600000);
        const result = await bridge.runCommand(args.session, {
          command: args.command,
          timeoutMs,
          profile: args.profile === 'powershell' ? 'powershell' : 'posix',
          outputMode: args.output_mode === 'raw' ? 'raw' : 'normalized',
          onTimeout: args.on_timeout === 'interrupt' ? 'interrupt' : 'report',
        });
        return text(JSON.stringify(result), !result.ok);
      } catch (e: any) {
        return text(String(e?.message || e), true);
      }
    }
  );

  server.registerTool(
    'send_input',
    {
      title: 'Send raw input / keys',
      description:
        'Send raw keystrokes to the session, as if typed by the user. Use for interactive flows run_command cannot handle: sudo/password prompts (let the human type secrets where possible), pager/vim commands, answering y/n, or Ctrl+C. "text" is sent verbatim first; each entry in "keys" is a named key sent after it. Only named keys go in "keys" (e.g. ["esc"], then text ":q" with keys ["enter"]); any literal characters must go in "text". Alternatively pass ordered "actions" (text/key items) instead of text/keys; the whole batch is validated before anything is sent.',
      inputSchema: {
        session: z.string().describe('Opaque session handle from list_sessions'),
        text: z.string().optional().describe('Literal text to type (any characters, sent verbatim)'),
        keys: z
          .array(z.string())
          .optional()
          .describe('Named keys sent in order, e.g. ["enter"], ["ctrl+c"], ["up", "up", "enter"]; for vim use keys ["esc"] then text ":q" + keys ["enter"]'),
        actions: z
          .array(
            z.discriminatedUnion('type', [
              z.object({ type: z.literal('text'), text: z.string() }),
              z.object({ type: z.literal('key'), key: z.string() }),
            ])
          )
          .optional()
          .describe('Ordered text/key actions, e.g. [{"type":"text","text":":q"},{"type":"key","key":"enter"}]. Mutually exclusive with text/keys'),
      },
    },
    async (args) => {
      try {
        type Action = { type: 'text'; text: string } | { type: 'key'; key: string };
        let actions: Action[] | null = null;
        if (args.actions !== undefined) {
          if (args.text !== undefined || args.keys !== undefined) {
            return text('actions is mutually exclusive with text/keys; pass one form only.', true);
          }
          if (!args.actions.length) return text('actions must contain at least one item.', true);
          let chars = 0;
          actions = args.actions.map((a) => {
            if (a.type === 'text') {
              if (!a.text) throw new Error('text actions must not be empty.');
              chars += a.text.length;
              return { type: 'text' as const, text: a.text };
            }
            // Validate the key name up front; the page hook re-validates before
            // dispatching, so an unknown key can never half-deliver a batch.
            mapKey(a.key);
            return { type: 'key' as const, key: a.key };
          });
          if (chars > MAX_SEND_CHARS) {
            return text(`INPUT_TOO_LARGE: refusing to send more than ${MAX_SEND_CHARS} characters in one call.`, true);
          }
        }
        if (actions) {
          const r = await bridge.sendInputActions(args.session, actions);
          return text(`Sent ${actions.length} action(s)${r?.mode ? ` (via ${r.mode})` : ''}.`);
        }
        let data = args.text ?? '';
        for (const k of args.keys ?? []) data += mapKey(k);
        if (!data) return text('Nothing to send: pass actions, text and/or keys.', true);
        if (data.length > MAX_SEND_CHARS) {
          return text(`INPUT_TOO_LARGE: refusing to send more than ${MAX_SEND_CHARS} characters in one call.`, true);
        }
        const r = await bridge.sendInput(args.session, data);
        return text(`Sent ${data.length} char(s)${r?.mode ? ` (via ${r.mode})` : ''}.`);
      } catch (e: any) {
        return text(String(e?.message || e), true);
      }
    }
  );

  server.registerTool(
    'wait_for',
    {
      title: 'Wait for output pattern',
      description:
        'Wait until a line matching a JavaScript regular expression (default) or an exact literal string appears in the session. If a matching line is already on screen/scrollback it returns immediately with already_present=true; otherwise it waits for a NEW matching line. Regex matching runs in an isolated V8 context with a hard time budget: invalid patterns return PATTERN_INVALID, runaway patterns return PATTERN_BUDGET_EXCEEDED (prefer match_mode="literal"). Returns the matched line or times out with the last screen lines.',
      inputSchema: {
        session: z.string().describe('Opaque session handle from list_sessions'),
        pattern: z.string().describe('JavaScript regular expression source (default) or exact text with match_mode="literal", matched against each terminal line'),
        match_mode: z
          .enum(['regex', 'literal'])
          .optional()
          .describe('"regex" (default) treats pattern as a regular expression; "literal" searches for the exact substring and never backtracks'),
        timeout_ms: z.number().int().optional().describe('How long to wait, in milliseconds (default 15000, max 600000)'),
      },
    },
    async (args) => {
      try {
        const pattern = args.pattern;
        const literal = args.match_mode === 'literal';
        if (literal) {
          if (!pattern) throw new Error('PATTERN_INVALID: pattern must be a non-empty string');
          if (pattern.length > MAX_LITERAL_CHARS) {
            throw new Error(`PATTERN_INVALID: pattern is ${pattern.length} characters; the limit is ${MAX_LITERAL_CHARS}`);
          }
        } else {
          regex.validate(pattern);
        }
        const timeoutMs = clamp(args.timeout_ms ?? 15000, 200, 600000);
        const findMatch = (s: Snap): { line: string; lines_from_end: number } | null => {
          const lines = s.text.split('\n');
          const m = literal ? findLastLiteral(pattern, lines) : regex.findLast(pattern, lines);
          if (m.index < 0 || m.line === null) return null;
          return { line: m.line, lines_from_end: lines.length - 1 - m.index };
        };
        let last = await snap(args.session, { scrollback: true });
        const initial = findMatch(last);
        if (initial) return text(JSON.stringify({ matched: true, already_present: true, ...(literal ? { match_mode: 'literal' } : {}), ...initial }));
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          await sleep(200);
          last = await snap(args.session, { scrollback: true });
          const m = findMatch(last);
          if (m) return text(JSON.stringify({ matched: true, already_present: false, ...(literal ? { match_mode: 'literal' } : {}), ...m }));
        }
        return text(
          JSON.stringify({
            matched: false,
            timed_out: true,
            ...(literal ? { match_mode: 'literal' } : {}),
            timeout_ms: timeoutMs,
            tail: tailLines(last.text, 20),
          })
        );
      } catch (e: any) {
        return text(String(e?.message || e), true);
      }
    }
  );
}
