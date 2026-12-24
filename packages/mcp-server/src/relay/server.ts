// Loopback SSH relay: a real SSH server that mirrors one web terminal.
//
// Any local SSH client (W Term, iTerm2, Xshell, OpenSSH) connects to
// 127.0.0.1:<relayPort> with the bridge token as the password. The relay polls
// the web terminal viewport and paints text/cursor into the SSH channel; client
// keystrokes are forwarded back through the same write path as send_input.
//
// Scope limits, on purpose:
// - listens on 127.0.0.1 only;
// - one password (the local pairing token), no keys, no agent forwarding;
// - no port forwarding, no SFTP, no subsystem: a session is a mirror only;
// - colors, mouse reporting and scrollback are not reproduced.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import ssh2 from 'ssh2';
import type { Connection, PseudoTtyInfo, ServerChannel } from 'ssh2';
import type { SessionInfo } from '../bridge.js';
import { ScreenPainter, type ScreenFrame } from './screen.js';

const { Server, utils } = ssh2;

/** Minimal bridge surface the relay needs; keeps the SSH layer unit-testable. */
export interface RelayBridge {
  listSessions(): Promise<SessionInfo[]>;
  requestSession(session: string, method: string, params: any, timeoutMs?: number, verify?: boolean): Promise<any>;
  sendInput(session: string, data: string, callerId?: number): Promise<any>;
  /** Same completion protocol as run_command, without the shell-confirmation gate. */
  runRelayCommand(
    session: string,
    command: string,
    timeoutMs?: number
  ): Promise<{ ok?: boolean; output?: string; exit_code?: number | null; error_code?: string; timed_out?: boolean }>;
}

export interface RelayInfo {
  enabled: boolean;
  port: number;
  clients: number;
}

export interface RelayOptions {
  port: number;
  token: string;
  hostKeyPath: string;
  bridge: RelayBridge;
  log?: (line: string) => void;
}

const FAST_POLL_MS = 150;
const SLOW_POLL_MS = 300;
const MAX_CHUNK = 16000;
const HINT_INTERVAL_MS = 2000;

export class RelayError extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message);
  }
}

function tokenMatches(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function errorCode(message: string): string {
  const m = /^([A-Z][A-Z0-9_]{2,40})(?::|\b)/.exec(message.trim());
  return m ? m[1] : 'ERROR';
}

/** User-facing hint for bridge error codes; unknown codes stay verbatim. */
function writeHint(message: string): string {
  const code = errorCode(message);
  switch (code) {
    case 'SESSION_BUSY':
      return '另一个客户端正在这个终端里执行命令，请稍后再输入。';
    case 'RUN_UNCERTAIN':
      return '上一次命令结果未确认：先在扩展里读取屏幕核实，再继续输入。';
    case 'STALE_SESSION':
      return '会话已失效（页面刷新或窗口关闭），请重新连接。';
    case 'READ_ONLY':
      return '这个终端是只读的，不能输入。';
    case 'INPUT_AMBIGUOUS':
      return '这个终端没有可用的输入通道。';
    case 'INPUT_TOO_LARGE':
      return '一次粘贴的内容过长，请分段发送。';
    default:
      return `输入失败（${code}）。`;
  }
}

function splitChunks(text: string): string[] {
  if (text.length <= MAX_CHUNK) return [text];
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += MAX_CHUNK) parts.push(text.slice(i, i + MAX_CHUNK));
  return parts;
}

function toFrame(snap: any): ScreenFrame {
  const lines = Array.isArray(snap?.lines)
    ? snap.lines.map((l: any) => (typeof l === 'string' ? l : String(l?.text ?? '')))
    : [];
  const rows = Number(snap?.rows) || Math.max(1, lines.length);
  const cols = Number(snap?.cols) || 80;
  const c = snap?.cursor;
  const cursor = c && Number.isFinite(c.x) && Number.isFinite(c.y) ? { x: Number(c.x), y: Number(c.y) } : null;
  return { lines, rows, cols, cursor };
}

function loadHostKey(file: string): string {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes('PRIVATE KEY')) return text;
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw e;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const pair = utils.generateKeyPairSync('ed25519');
  fs.writeFileSync(file, pair.private);
  fs.chmodSync(file, 0o600);
  return pair.private;
}

/**
 * Pick the terminal to mirror. The username may be a session handle (s_...)
 * from list_sessions; anything else uses the first confirmed session, else the
 * first listed one.
 */
export function pickSession(username: string, sessions: SessionInfo[]): SessionInfo {
  if (!sessions.length) {
    throw new RelayError(
      'NO_SESSION',
      '没有可用的终端会话：打开堡垒机页面，等扩展弹窗列出终端后再连接（或先在弹窗点「确认可写」）。'
    );
  }
  if (/^s_[A-Za-z0-9_-]+$/.test(username)) {
    const hit = sessions.find((s) => s.session === username);
    if (!hit) {
      throw new RelayError('NO_SESSION', `会话 ${username} 不在当前列表中（页面可能已刷新），请重新列举后再连接。`);
    }
    return hit;
  }
  return sessions.find((s) => s.confirmed) || sessions[0];
}

export class TerminalRelay {
  private server?: InstanceType<typeof Server>;
  private connections = new Set<Connection>();
  private boundPort = 0;
  private started = false;
  // Exec commands share the terminal write path; queue them so a concurrent
  // monitoring request cannot fail with SESSION_BUSY and kill the client.
  private execQueue: Promise<void> = Promise.resolve();

  constructor(private opts: RelayOptions) {}

  get port(): number {
    return this.boundPort;
  }

  info(): RelayInfo {
    return { enabled: this.started, port: this.boundPort, clients: this.connections.size };
  }

  async start(): Promise<RelayInfo> {
    const hostKey = loadHostKey(this.opts.hostKeyPath);
    const server = new Server({ hostKeys: [hostKey] }, (client) => this.handleClient(client));
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (e: Error) => reject(e);
        server.once('error', onError);
        server.listen(this.opts.port, '127.0.0.1', () => {
          server.removeListener('error', onError);
          server.on('error', (e: Error) => this.opts.log?.(`relay server error: ${e?.message || e}`));
          const addr = server.address();
          this.boundPort = typeof addr === 'object' && addr ? addr.port : this.opts.port;
          this.started = true;
          resolve();
        });
      });
    } catch (e) {
      try {
        server.close();
      } catch {}
      this.server = undefined;
      throw e;
    }
    return this.info();
  }

  stop(): void {
    this.started = false;
    for (const c of this.connections) {
      try {
        c.end();
      } catch {}
    }
    this.connections.clear();
    try {
      this.server?.close();
    } catch {}
    this.server = undefined;
  }

  private handleClient(client: Connection): void {
    this.connections.add(client);
    let username = 'relay';
    let authed = false;
    this.opts.log?.('ssh client connected');

    client.on('authentication', (ctx) => {
      if (ctx.username) username = ctx.username;
      if (ctx.method === 'password') {
        if (tokenMatches(String(ctx.password || ''), this.opts.token)) {
          authed = true;
          this.opts.log?.(`password authentication accepted for ${username}`);
          ctx.accept();
        } else {
          this.opts.log?.('password authentication rejected');
          ctx.reject(['password', 'keyboard-interactive']);
        }
        return;
      }
      if (ctx.method === 'keyboard-interactive') {
        ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers: string[]) => {
          if (tokenMatches(String(answers?.[0] || ''), this.opts.token)) {
            authed = true;
            this.opts.log?.(`keyboard-interactive authentication accepted for ${username}`);
            ctx.accept();
          } else {
            this.opts.log?.('keyboard-interactive authentication rejected');
            ctx.reject(['password', 'keyboard-interactive']);
          }
        });
        return;
      }
      this.opts.log?.(`authentication method rejected: ${ctx.method}`);
      ctx.reject(['password', 'keyboard-interactive']);
    });

    client.on('ready', () => {
      if (!authed) {
        client.end();
        return;
      }
      client.on('session', (accept) => {
        const session = accept();
        let pty: PseudoTtyInfo | undefined;
        session.on('pty', (acceptPty?: () => void, _reject?: () => void, info?: PseudoTtyInfo) => {
          pty = info;
          this.opts.log?.(`pty requested: ${info?.term || '?'} ${info?.cols || 0}x${info?.rows || 0}`);
          try {
            acceptPty?.();
          } catch {}
        });
        // window-change usually has wantReply=false, so ssh2 passes no accept
        // callback; calling it unconditionally threw and killed the connection.
        session.on('window-change', (acceptChange?: () => void, _reject?: () => void, info?: { cols?: number; rows?: number }) => {
          try {
            acceptChange?.();
          } catch {}
          void pty;
          this.opts.log?.(`window-change: ${info?.cols || 0}x${info?.rows || 0}`);
        });
        // Accept environment requests: clients that treat a refused env request
        // as fatal would otherwise drop the whole connection right after login.
        session.on('env', (acceptEnv?: () => void) => {
          try {
            acceptEnv?.();
          } catch {}
        });
        session.on('signal', (acceptSignal?: () => void) => {
          try {
            acceptSignal?.();
          } catch {}
        });
        session.on('shell', (acceptShell: () => ServerChannel) => {
          this.opts.log?.('shell requested');
          this.attach(acceptShell(), username);
        });
        // Clients like W Term open a short exec channel right after the shell
        // to collect host stats. Refusing it makes the client drop the whole
        // connection, so run the command through the web terminal and return
        // its real output and exit status instead.
        session.on('exec', (acceptExec: () => ServerChannel, _reject: () => void, info: { command?: string }) => {
          const command = String(info?.command || '');
          this.opts.log?.(`exec requested (${command.length} bytes)`);
          this.runExec(acceptExec(), username, command);
        });
      });
    });

    // Answer liveness probes so the client does not mark the relay as dead.
    (client as any).on('request', (accept: any, reject: any, name: string) => {
      if (name === 'keepalive@openssh.com') {
        try {
          accept?.();
        } catch {}
        return;
      }
      try {
        reject?.();
      } catch {}
    });

    client.on('error', (e: Error) => this.opts.log?.(`ssh client error: ${e?.message || e}`));
    client.on('close', () => {
      this.connections.delete(client);
      this.opts.log?.('ssh client disconnected');
    });
  }

  /** One-shot exec channel: run in the web terminal, return output and status. */
  private runExec(channel: ServerChannel, username: string, command: string): void {
    const finish = (code: number, out: string, err?: string) => {
      try {
        if (out) channel.write(out.endsWith('\n') ? out : out + '\n');
      } catch {}
      try {
        if (err) channel.stderr.write(err.endsWith('\n') ? err : err + '\n');
      } catch {}
      try {
        channel.exit(code);
        channel.end();
      } catch {}
    };
    const run = async () => {
      try {
        const chosen = pickSession(username, await this.opts.bridge.listSessions()).session;
        const result = await this.opts.bridge.runRelayCommand(chosen, command, 15000);
        const output = String(result?.output ?? '').slice(0, 65536);
        const code = result?.timed_out ? 124 : typeof result?.exit_code === 'number' ? result.exit_code : result?.ok ? 0 : 1;
        this.opts.log?.(`exec finished: code=${code} bytes=${output.length}`);
        finish(code, output, result?.error_code ? `[relay] ${result.error_code}` : undefined);
      } catch (e: any) {
        const message = String(e?.message || e);
        this.opts.log?.(`exec failed: ${message.slice(0, 200)}`);
        finish(1, '', `[relay] ${message}`);
      }
    };
    this.execQueue = this.execQueue.then(run, run).catch(() => {});
  }

  private attach(channel: ServerChannel, username: string): void {
    const painter = new ScreenPainter();
    const decoder = new StringDecoder('utf8');
    const queued: string[] = [];
    let session = '';
    let closed = false;
    let timer: NodeJS.Timeout | null = null;
    let staleAttempts = 0;
    let lastHint = { text: '', at: 0 };

    const write = (text: string) => {
      if (!text) return;
      try {
        channel.write(text);
      } catch {}
    };

    const hint = (text: string) => {
      const now = Date.now();
      if (lastHint.text === text && now - lastHint.at < HINT_INTERVAL_MS) return;
      lastHint = { text, at: now };
      try {
        channel.stderr.write(`\r\n[relay] ${text}\r\n`);
      } catch {}
    };

    const end = (message?: string) => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      this.opts.log?.(`shell channel closed${message ? `: ${message.slice(0, 200)}` : ''}`);
      if (message) write(`\r\n${message}\r\n`);
      write(painter.stop());
      try {
        channel.exit(0);
        channel.end();
      } catch {}
    };

    const forward = (text: string) => {
      if (!text) return;
      if (!session) {
        // Keystrokes typed while the session list is still loading.
        queued.push(text);
        return;
      }
      for (const part of splitChunks(text)) {
        void this.opts.bridge.sendInput(session, part).catch((e: any) => {
          hint(writeHint(String(e?.message || e)));
        });
      }
    };

    channel.on('data', (buf: Buffer) => forward(decoder.write(buf)));
    channel.on('end', () => end());
    channel.on('close', () => end());
    channel.on('error', () => end());

    void (async () => {
      try {
        session = pickSession(username, await this.opts.bridge.listSessions()).session;
      } catch (e: any) {
        end(`[relay] ${String(e?.message || e)}`);
        return;
      }
      if (closed) return;
      this.opts.log?.(`shell mirroring ${session}`);
      write(painter.start());
      for (const text of queued.splice(0)) forward(text);

      const tick = async () => {
        if (closed) return;
        let delay = FAST_POLL_MS;
        try {
          const snap = await this.opts.bridge.requestSession(session, 'snapshot', { view: 'viewport' }, 3000);
          if (closed) return;
          staleAttempts = 0;
          write(painter.render(toFrame(snap)));
          const mode = String(snap?.mode || '');
          // Canvas and hterm reads walk the page DOM/model; poll them slower.
          delay = mode === 'canvas' || mode === 'hterm' ? SLOW_POLL_MS : FAST_POLL_MS;
        } catch (e: any) {
          const message = String(e?.message || e);
          if (errorCode(message) === 'STALE_SESSION') {
            // A reload replaces the document id. Re-pick the terminal instead of
            // dropping the SSH session; only give up after repeated failures.
            staleAttempts++;
            this.opts.log?.(`stale session (attempt ${staleAttempts}): ${message.slice(0, 160)}`);
            if (staleAttempts <= 3) {
              try {
                session = pickSession(username, await this.opts.bridge.listSessions()).session;
                painter.invalidate();
                hint('会话已刷新，正在重新附着…');
                timer = setTimeout(() => void tick(), 500);
                return;
              } catch {}
            }
            end('[relay] 会话已失效（页面刷新或窗口关闭），请重新连接。');
            return;
          }
          hint(writeHint(message));
        }
        timer = setTimeout(() => void tick(), delay);
      };
      void tick();
    })();
  }
}
