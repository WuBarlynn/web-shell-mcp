import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Bridge } from './bridge.js';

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
  cursor?: { x: number; y: number } | null;
}

// Find the completion marker, tolerating terminals whose physical lines wrap
// (canvas/hterm): the marker may straddle two adjacent rows.
type MarkerHit = { idx: number; prefix: string; consumedPrev: boolean; match: RegExpExecArray };
function findMarker(lines: string[], re: RegExp): MarkerHit | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = re.exec(lines[i]);
    if (m) return { idx: i, prefix: lines[i].slice(0, m.index), consumedPrev: false, match: m };
    if (i > 0) {
      const comb = lines[i - 1] + lines[i];
      const m2 = re.exec(comb);
      if (m2 && m2.index >= lines[i - 1].length) {
        return { idx: i, prefix: comb.slice(0, m2.index), consumedPrev: true, match: m2 };
      }
    }
  }
  return null;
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
  if (t in KEY_CODES) return KEY_CODES[t];
  const m = /^ctrl\+([a-z])$/.exec(t);
  if (m) return String.fromCharCode(m[1].charCodeAt(0) - 96);
  throw new Error(`unknown key "${token}". Supported: enter, tab, esc, space, backspace, delete, up, down, left, right, home, end, pageup, pagedown, f1..f12, ctrl+a..ctrl+z`);
}

export function registerTools(server: McpServer, bridge: Bridge): void {
  const busy = new Set<string>();

  const snap = async (session: string, scrollback: boolean): Promise<Snap> =>
    (await bridge.requestSession(session, 'snapshot', { scrollback }, 5000)) as Snap;

  const sendInput = async (session: string, data: string): Promise<any> =>
    bridge.requestSession(session, 'input', { data }, 10000);

  server.registerTool(
    'list_sessions',
    {
      title: 'List web terminal sessions',
      description:
        'List shell terminals (xterm.js) currently present in connected browsers/tabs/iframes, e.g. web bastion host sessions. Call this first to get session ids for the other tools.',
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
            'A browser is connected, but no xterm.js terminal was found in any open tab/frame. Open a web terminal (bastion) tab and retry.',
            true
          );
        }
        const lines = sessions.map(
          (s) =>
            `${s.session}\n  title: ${s.title || '(none)'}\n  url: ${s.url}\n  ${s.cols}x${s.rows}  mode=${s.mode}  alt_screen=${s.altScreen}${s.visible ? '' : '  (hidden/zero-size)'}`
        );
        return text(`${sessions.length} terminal(s):\n\n${lines.join('\n')}\n\nUse read_screen / run_command / send_input / wait_for with one of these session ids.`);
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
        'Return the current text of a terminal session. By default only the visible screen; set scrollback=true to include scrollback history. Also reports cursor position and whether an alternate screen (vim/less/top) is active.',
      inputSchema: {
        session: z.string().describe('Session id from list_sessions, e.g. "c1:12:0:t1"'),
        scrollback: z.boolean().optional().describe('Include scrollback history (default false = visible screen only)'),
      },
    },
    async (args) => {
      try {
        const s = await snap(args.session, !!args.scrollback);
        const cursor = s.cursor ? `${s.cursor.y + 1},${s.cursor.x + 1}` : 'n/a';
        const meta = `mode=${s.mode} cols=${s.cols} rows=${s.rows} alt_screen=${s.altScreen} cursor=${cursor}`;
        return text(`${meta}\n---\n${s.text}`);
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
        'Run a shell command in the session and return its output and exit code when it finishes. Handles arbitrary commands (including multi-line) by base64-encoding them into a one-line eval wrapper with an end marker, so output capture is reliable. The session must be at a normal shell prompt (not inside vim/less/top — see alt_screen in read_screen). Waits up to timeout_ms (default 30000); on timeout sends Ctrl+C and returns the last screen content. Do not use for commands that prompt for input; use send_input + read_screen for interactive flows.',
      inputSchema: {
        session: z.string().describe('Session id from list_sessions'),
        command: z.string().describe('Shell command to run (single- or multi-line; executed via eval in the current shell)'),
        timeout_ms: z.number().int().optional().describe('How long to wait for completion, in milliseconds (default 30000, max 600000)'),
      },
    },
    async (args) => {
      const session = args.session;
      if (busy.has(session)) {
        return text('A command is already running in this session. Wait for it (read_screen / wait_for) or send Ctrl+C via send_input.', true);
      }
      busy.add(session);
      try {
        const timeoutMs = clamp(args.timeout_ms ?? 30000, 500, 600000);
        const pre = await snap(session, false);
        if (pre.altScreen) {
          return text(
            'This session is on the alternate screen (a full-screen program like vim/less/top is open). Exit it first with send_input (e.g. keys ["esc", "q"] or text ":q" + keys ["enter"]), or drive it manually with send_input + read_screen.',
            true
          );
        }
        const id = crypto.randomBytes(3).toString('hex');
        const markerRe = new RegExp(`__WSM_${id}__(\\d+)`);
        const b64 = Buffer.from(args.command, 'utf8').toString('base64');
        const line = `eval "$(printf %s '${b64}' | base64 -d)"; echo __WSM_${id}__$?`;
        await sendInput(session, line + '\r');

        const deadline = Date.now() + timeoutMs;
        let exitCode: number | null = null;
        while (Date.now() < deadline) {
          await sleep(150);
          const s = await snap(session, false);
          const hit = findMarker(s.text.split('\n'), markerRe);
          if (hit) {
            exitCode = Number(hit.match[1]);
            break;
          }
        }
        if (exitCode === null) {
          try {
            await sendInput(session, '\x03');
          } catch {}
          await sleep(300);
          const s = await snap(session, false).catch(() => null);
          const tail = s ? tailLines(s.text, 25) : '(screen not readable)';
          return text(
            `Timed out after ${timeoutMs}ms; sent Ctrl+C to interrupt.\n--- last screen content ---\n${tail}\n---\nIf the command is still waiting for input, use send_input; if it legitimately needs longer, retry with a larger timeout_ms.`,
            true
          );
        }

        const full = await snap(session, true);
        const lines = full.text.split('\n');
        const hit = findMarker(lines, markerRe);
        if (!hit) {
          return text('The command finished but its completion marker vanished from the scrollback (buffer too small or screen was cleared). Use read_screen to inspect the result.', true);
        }
        const lit = `__WSM_${id}__$?`;
        const spansInto = (prev: string, cur: string, needle: string): boolean => {
          const comb = prev + cur;
          const p = comb.indexOf(needle);
          return p >= 0 && p < prev.length && p + needle.length > prev.length;
        };
        let echoEnd = -1;
        for (let i = hit.idx - 1; i >= 0 && i >= hit.idx - 300; i--) {
          if (lines[i].indexOf(lit) >= 0) {
            echoEnd = i;
            break;
          }
          if (i > 0 && spansInto(lines[i - 1], lines[i], lit)) {
            echoEnd = i;
            break;
          }
        }
        let startIdx = echoEnd;
        if (startIdx < 0) {
          const probe = b64.slice(0, Math.min(16, b64.length));
          for (let i = hit.idx - 1; i >= 0; i--) {
            if (lines[i].indexOf(probe) >= 0) {
              startIdx = i;
              break;
            }
            if (i > 0 && spansInto(lines[i - 1], lines[i], probe)) {
              startIdx = i;
              break;
            }
          }
        }
        let truncated = startIdx < 0;
        const to = hit.idx - (hit.consumedPrev ? 1 : 0);
        const outLines = startIdx >= 0 ? lines.slice(startIdx + 1, Math.max(startIdx + 1, to)) : lines.slice(0, Math.max(0, to));
        if (hit.prefix.trim()) outLines.push(hit.prefix);
        let output = outLines.join('\n').replace(/\s+$/, '');
        const MAX = 60000;
        if (output.length > MAX) {
          truncated = true;
          output = '...(earlier output truncated)...\n' + output.slice(-MAX);
        }
        return text(JSON.stringify({ exit_code: exitCode, timed_out: false, truncated, output }));
      } catch (e: any) {
        return text(String(e?.message || e), true);
      } finally {
        busy.delete(session);
      }
    }
  );

  server.registerTool(
    'send_input',
    {
      title: 'Send raw input / keys',
      description:
        'Send raw keystrokes to the session, as if typed by the user. Use for interactive flows run_command cannot handle: sudo/password prompts (let the human type secrets where possible), pager/vim commands, answering y/n, or Ctrl+C. "text" is sent verbatim first; each entry in "keys" is a named key sent after it.',
      inputSchema: {
        session: z.string().describe('Session id from list_sessions'),
        text: z.string().optional().describe('Literal text to type (any characters, sent verbatim)'),
        keys: z
          .array(z.string())
          .optional()
          .describe('Named keys sent in order, e.g. ["enter"], ["ctrl+c"], ["esc", ":q", "enter"], ["up", "up", "enter"]'),
      },
    },
    async (args) => {
      try {
        let data = args.text ?? '';
        for (const k of args.keys ?? []) data += mapKey(k);
        if (!data) return text('Nothing to send: pass text and/or keys.', true);
        const r = await sendInput(args.session, data);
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
        'Wait until a line matching a JavaScript regular expression appears in the session. If a matching line is already on screen/scrollback it returns immediately with already_present=true; otherwise it waits for a NEW matching line. Returns the matched line or times out with the last screen lines.',
      inputSchema: {
        session: z.string().describe('Session id from list_sessions'),
        pattern: z.string().describe('JavaScript regular expression source, matched against each terminal line'),
        timeout_ms: z.number().int().optional().describe('How long to wait, in milliseconds (default 15000, max 600000)'),
      },
    },
    async (args) => {
      try {
        const re = new RegExp(args.pattern);
        const timeoutMs = clamp(args.timeout_ms ?? 15000, 200, 600000);
        const findMatch = (s: Snap): { line: string; lines_from_end: number } | null => {
          const lines = s.text.split('\n');
          for (let i = lines.length - 1; i >= 0; i--) {
            if (re.test(lines[i])) return { line: lines[i], lines_from_end: lines.length - 1 - i };
          }
          return null;
        };
        let last = await snap(args.session, true);
        const initial = findMatch(last);
        if (initial) return text(JSON.stringify({ matched: true, already_present: true, ...initial }));
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          await sleep(200);
          last = await snap(args.session, true);
          const m = findMatch(last);
          if (m) return text(JSON.stringify({ matched: true, already_present: false, ...m }));
        }
        return text(JSON.stringify({ matched: false, timed_out: true, timeout_ms: timeoutMs, tail: tailLines(last.text, 20) }));
      } catch (e: any) {
        return text(String(e?.message || e), true);
      }
    }
  );
}
