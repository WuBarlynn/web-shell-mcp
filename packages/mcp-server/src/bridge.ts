import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { runShellCommand, preSendErrorCode, type RunOptions, type RunResult, type RunnerSnapshot } from './command/runner.js';
import { newRunId } from './command/marker.js';
import { redactTitle, redactUrl } from './redact.js';
import {
  SessionRegistry,
  StaleSessionError,
  parseBrowserKey,
  targetKey,
  type SessionTarget,
} from './sessions.js';

export interface SessionInfo {
  session: string;
  title: string;
  url: string;
  cols: number;
  rows: number;
  mode: string;
  altScreen: boolean;
  /** normal | alternate for xterm instances; unknown when the renderer cannot tell. */
  screen: string;
  visible: boolean;
  /** The user explicitly confirmed this target as a ready shell. */
  confirmed: boolean;
  browser: number;
  warnings: string[];
}

export type BridgeMode = 'primary' | 'proxy';

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** Socket the request was written to; a close rejects exactly these. */
  ws: WebSocket;
}

interface ProxyPending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

type LockState = 'validating' | 'dispatched' | 'waiting';

interface SessionLock {
  runId: string;
  callerId: number;
  state: LockState;
  expiresAt: number;
}

/** Bumped whenever the browser <-> bridge message contract changes. */
const BRIDGE_PROTO = 2;
const FEATURES = ['opaque-sessions', 'owner-runs', 'document-id'];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function tokenMatches(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function wireKey(t: SessionTarget, proto: number): string {
  // Extensions older than proto 2 only understand tab:frame:terminal.
  return proto >= 2 ? `${t.tabId}:${t.frameId}:${t.docId}:${t.terminalId}` : `${t.tabId}:${t.frameId}:${t.terminalId}`;
}

function isUncertainResult(r: RunResult): boolean {
  if (r.delivery === 'not_sent') return false;
  if (r.delivery === 'unknown') return true;
  if (r.timed_out) return true;
  return r.error_code === 'DELIVERY_UNKNOWN' || r.error_code === 'SNAPSHOT_FAILED' || r.error_code === 'OUTPUT_INCOMPLETE';
}

// One process owns the bridge port ("primary"). If several MCP clients launch
// the server at once, the extra processes attach to the owner as proxies and
// forward tool requests over the same WebSocket. If the owner goes away, a
// proxy promotes itself back to primary so the remaining clients keep working.
//
// The owner is the single writer for each terminal: run_command executes here
// (never in a proxy), so two MCP clients cannot interleave keystrokes. It also
// owns the opaque session handles and the per-session write locks.
export class Bridge {
  private wss?: WebSocketServer;
  private clients = new Map<WebSocket, number>();
  private clientById = new Map<number, WebSocket>();
  private clientProto = new Map<number, number>();
  private peerIds = new Map<WebSocket, number>();
  private pending = new Map<string, Pending>();
  private seq = 0;
  private nextClientId = 1;
  private registry = new SessionRegistry();
  private locks = new Map<string, SessionLock>();
  private uncertain = new Set<string>();
  // Targets the user explicitly confirmed as a ready shell in the extension
  // popup. Scoped to the full target (including document and terminal id), so
  // navigation or an instance replacement cannot inherit a confirmation.
  private confirmed = new Set<string>();
  /** True when the last listing had an unresponsive browser or frame. */
  lastListPartial = false;
  // Loopback SSH relay status, pushed to the extension so its popup can show
  // the port and open a local SSH client.
  private relayInfo?: () => { enabled: boolean; port: number; clients: number };

  // proxy-mode state
  private proxyMode = false;
  private proxyWs?: WebSocket;
  private proxyPending = new Map<string, ProxyPending>();
  private proxySeq = 0;
  private lastKnownClients = 0;
  private closed = false;
  private recovering = false;

  constructor(
    private port: number,
    private token: string
  ) {}

  async start(): Promise<BridgeMode> {
    try {
      await this.listen();
      return 'primary';
    } catch (err: any) {
      if (err && err.code === 'EADDRINUSE') {
        if (await this.connectProxy(2500)) {
          this.proxyMode = true;
          return 'proxy';
        }
        throw new Error(`127.0.0.1:${this.port} is already in use and is not answering as a Web Shell bridge with the configured token`);
      }
      throw err;
    }
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: this.port, maxPayload: 4 * 1024 * 1024 });
      this.wss = wss;
      const onErr = (err: any) => {
        if (this.wss === wss) this.wss = undefined;
        try {
          wss.close();
        } catch {}
        reject(err);
      };
      wss.once('error', onErr);
      wss.once('listening', () => {
        wss.removeListener('error', onErr);
        wss.on('error', () => {});
        resolve();
      });
      wss.on('connection', (ws) => this.onConnection(ws));
    });
  }

  close(): void {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('bridge closed'));
    }
    this.pending.clear();
    for (const p of this.proxyPending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('bridge closed'));
    }
    this.proxyPending.clear();
    try {
      this.wss?.close();
    } catch {}
    try {
      this.proxyWs?.close();
    } catch {}
  }

  get clientCount(): number {
    return this.proxyMode ? this.lastKnownClients : this.clients.size;
  }

  setRelayInfo(fn: () => { enabled: boolean; port: number; clients: number }): void {
    this.relayInfo = fn;
  }

  /** Push the current relay state to every connected browser. */
  broadcastRelayInfo(): void {
    if (!this.relayInfo) return;
    let info: { enabled: boolean; port: number; clients: number };
    try {
      info = this.relayInfo();
    } catch {
      return;
    }
    const msg = JSON.stringify({ type: 'relayInfo', enabled: !!info.enabled, port: info.port, clients: info.clients });
    for (const ws of this.clients.keys()) {
      try {
        ws.send(msg);
      } catch {}
    }
  }

  private callerIdFor(ws: WebSocket): number {
    return this.clients.get(ws) ?? this.peerIds.get(ws) ?? 0;
  }

  private onConnection(ws: WebSocket): void {
    let authed = false;
    let alive = true;
    const helloTimer = setTimeout(() => {
      if (!authed) ws.terminate();
    }, 5000);

    const pingTimer = setInterval(() => {
      if (!authed) return;
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {}
    }, 30000);

    ws.on('pong', () => {
      alive = true;
    });

    ws.on('message', (raw) => {
      alive = true;
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!authed) {
        if (m && m.type === 'hello' && typeof m.token === 'string' && tokenMatches(m.token, this.token)) {
          authed = true;
          clearTimeout(helloTimer);
          const isPeer = m.role === 'peer';
          const proto = Number.isInteger(m.proto) ? Number(m.proto) : 1;
          let clientId: number | undefined;
          if (isPeer) {
            this.peerIds.set(ws, this.nextClientId++);
          } else {
            clientId = this.nextClientId++;
            this.clients.set(ws, clientId);
            this.clientById.set(clientId, ws);
            this.clientProto.set(clientId, proto);
          }
          ws.send(
            JSON.stringify({
              type: 'welcome',
              role: isPeer ? 'peer' : 'owner',
              clientId,
              proto: BRIDGE_PROTO,
              features: FEATURES,
            })
          );
          // Browsers display the relay endpoint; peers have no UI and need none.
          if (!isPeer && this.relayInfo) {
            try {
              const info = this.relayInfo();
              ws.send(JSON.stringify({ type: 'relayInfo', enabled: !!info.enabled, port: info.port, clients: info.clients }));
            } catch {}
          }
        } else {
          ws.close(4001, 'unauthorized');
        }
        return;
      }
      if (m?.type === 'res') {
        // Browsers answer requests; peers must not be able to inject answers.
        if (!this.clients.has(ws)) return;
        const p = this.pending.get(String(m.id));
        if (!p) return;
        // Only the socket the request was written to may answer it. Ids are
        // guessable counters, so another connected browser must not complete
        // (or fail) someone else's request.
        if (p.ws !== ws) return;
        this.pending.delete(String(m.id));
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result);
        else p.reject(new Error(String(m.error || 'browser error')));
      } else if (m?.type === 'confirm') {
        // Only an authenticated browser may confirm one of its own terminals.
        const cid = this.clients.get(ws);
        if (cid === undefined) return;
        const parsed = parseBrowserKey(String(m.key || ''));
        if (!parsed) return;
        this.confirmTarget({ clientId: cid, ...parsed });
      } else if (m?.type === 'fwd') {
        // Only proxy peers may forward tool calls to the owner.
        if (!this.peerIds.has(ws)) {
          try {
            ws.close(4003, 'role mismatch');
          } catch {}
          return;
        }
        void this.handleFwd(ws, m);
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      const cid = this.clients.get(ws);
      this.clients.delete(ws);
      this.peerIds.delete(ws);
      if (cid !== undefined) {
        this.clientById.delete(cid);
        this.clientProto.delete(cid);
        // Handles for a browser that is gone must not resolve again.
        this.registry.invalidateClient(cid);
        // Locks and uncertain records belong to this browser connection; a
        // reconnect must not inherit them.
        const prefix = `${cid}:`;
        for (const key of Array.from(this.locks.keys())) {
          if (key.startsWith(prefix)) this.locks.delete(key);
        }
        for (const key of Array.from(this.uncertain)) {
          if (key.startsWith(prefix)) this.uncertain.delete(key);
        }
        for (const key of Array.from(this.confirmed)) {
          if (key.startsWith(prefix)) this.confirmed.delete(key);
        }
      }
      // Requests written to this socket can never be answered now; reject them
      // immediately instead of waiting for their individual timeouts. Ids are
      // never reused, so a late reply cannot resolve a newer request.
      for (const [id, p] of this.pending) {
        if (p.ws !== ws) continue;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.reject(new Error('the browser connection closed before answering — call list_sessions again'));
      }
    });
    ws.on('error', () => {});
  }

  private async handleFwd(ws: WebSocket, m: any): Promise<void> {
    try {
      let result: any;
      if (m.method === 'listSessions') {
        result = { sessions: await this.listSessions(), clients: this.clients.size };
      } else if (m.method === 'requestSession') {
        // Forwarded peers may only read; writes must use the dedicated
        // runCommand/sendInput methods so they pass through the owner lease.
        const method = String(m.params?.method);
        if (method !== 'snapshot' && method !== 'list') {
          throw new Error('PROXY_READ_ONLY: only screen reads may be forwarded through requestSession.');
        }
        result = await this.requestSession(String(m.params?.session), method, m.params?.params, Number(m.params?.timeoutMs) || 5000, !!m.params?.verify);
      } else if (m.method === 'runCommand') {
        result = await this.runCommand(String(m.params?.session), m.params?.opts || {}, this.callerIdFor(ws));
      } else if (m.method === 'runRelayCommand') {
        result = await this.runRelayCommand(String(m.params?.session), String(m.params?.command ?? ''), Number(m.params?.timeoutMs) || 15000, this.callerIdFor(ws));
      } else if (m.method === 'sendInput') {
        result = await this.sendInput(String(m.params?.session), String(m.params?.data ?? ''), this.callerIdFor(ws));
      } else if (m.method === 'sendInputActions') {
        result = await this.sendInputActions(String(m.params?.session), m.params?.actions, this.callerIdFor(ws));
      } else {
        throw new Error('unknown proxy method ' + String(m.method));
      }
      ws.send(JSON.stringify({ type: 'fwd-res', id: m.id, ok: true, result }));
    } catch (e: any) {
      try {
        ws.send(JSON.stringify({ type: 'fwd-res', id: m.id, ok: false, error: String(e?.message || e) }));
      } catch {}
    }
  }

  private connectProxy(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(`ws://127.0.0.1:${this.port}`);
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {}
        resolve(false);
      }, timeoutMs);
      ws.on('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token: this.token, role: 'peer', proto: BRIDGE_PROTO }));
      });
      ws.on('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
          return;
        }
        if (this.proxyWs === ws) this.onProxyClosed();
      });
      ws.on('message', (raw) => {
        let m: any;
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (m?.type === 'welcome' && !settled) {
          settled = true;
          clearTimeout(timer);
          this.proxyWs = ws;
          resolve(true);
          return;
        }
        if (m?.type === 'fwd-res') {
          const p = this.proxyPending.get(String(m.id));
          if (!p) return;
          this.proxyPending.delete(String(m.id));
          clearTimeout(p.timer);
          if (m.ok) p.resolve(m.result);
          else p.reject(new Error(String(m.error || 'bridge owner error')));
        }
      });
    });
  }

  private onProxyClosed(): void {
    this.proxyWs = undefined;
    this.lastKnownClients = 0;
    for (const p of this.proxyPending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('connection to the bridge owner was lost; retry in a moment'));
    }
    this.proxyPending.clear();
    if (this.closed || this.recovering) return;
    this.recovering = true;
    void this.recover();
  }

  private async recover(): Promise<void> {
    while (!this.closed) {
      try {
        await this.listen();
        this.proxyMode = false;
        this.lastKnownClients = 0;
        this.recovering = false;
        console.error('[web-shell-mcp] bridge owner went away; this instance is now the bridge owner');
        return;
      } catch {}
      if (this.closed) break;
      if (await this.connectProxy(1500)) {
        this.recovering = false;
        console.error('[web-shell-mcp] re-attached to the bridge owner');
        return;
      }
      await new Promise((r) => setTimeout(r, 800));
    }
    this.recovering = false;
  }

  private fwd(method: string, params: any, timeoutMs: number): Promise<any> {
    const ws = this.proxyWs;
    if (!ws || ws.readyState !== 1) {
      return Promise.reject(new Error('bridge owner is reconnecting; retry in a moment'));
    }
    return new Promise((resolve, reject) => {
      const id = 'p' + ++this.proxySeq;
      const timer = setTimeout(() => {
        this.proxyPending.delete(id);
        reject(new Error(`bridge owner did not answer "${method}" within ${timeoutMs}ms`));
      }, timeoutMs);
      this.proxyPending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ type: 'fwd', id, method, params }));
      } catch (e: any) {
        this.proxyPending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private request(ws: WebSocket, method: string, params: any, timeoutMs: number): Promise<any> {
    let inFlight = 0;
    for (const p of this.pending.values()) if (p.ws === ws) inFlight++;
    if (this.pending.size >= 512 || inFlight >= 64) {
      return Promise.reject(new Error('SESSION_BUSY: too many in-flight bridge requests; retry shortly'));
    }
    return new Promise((resolve, reject) => {
      const id = String(++this.seq);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`browser did not answer "${method}" within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, ws });
      try {
        ws.send(JSON.stringify({ type: 'req', id, method, params }));
      } catch (e: any) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private confirmTarget(target: SessionTarget): void {
    const key = targetKey(target);
    this.confirmed.delete(key);
    this.confirmed.add(key);
    while (this.confirmed.size > 512) {
      const oldest = this.confirmed.keys().next().value;
      if (oldest === undefined) break;
      this.confirmed.delete(oldest);
    }
  }

  async listSessions(): Promise<SessionInfo[]> {
    this.lastListPartial = false;
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      const r = await this.fwd('listSessions', {}, 6000);
      this.lastKnownClients = Number(r?.clients) || 0;
      return (r?.sessions || []) as SessionInfo[];
    }
    const entries = Array.from(this.clients.entries());
    const rows: { info: SessionInfo; target: SessionTarget }[] = [];
    const seenByClient = new Map<number, Set<string>>();
    const listed = new Set<number>();
    await Promise.all(
      entries.map(async ([ws, clientId]) => {
        const seen = new Set<string>();
        seenByClient.set(clientId, seen);
        const proto = this.clientProto.get(clientId) ?? 1;
        try {
          const r = await this.request(ws, 'list', {}, 3500);
          listed.add(clientId);
          if (r?.partial) this.lastListPartial = true;
          for (const s of r?.sessions || []) {
            const parsed = parseBrowserKey(String(s?.key || ''));
            if (!parsed) continue;
            const target: SessionTarget = { clientId, ...parsed };
            const key = targetKey(target);
            seen.add(key);
            // The page hook owns the confirmation state per terminal identity;
            // a listing refreshes it and drops confirmations that disappeared.
            if (s.confirmed === true) this.confirmTarget(target);
            else this.confirmed.delete(key);
            rows.push({
              target,
              info: {
                session: this.registry.issue(target),
                title: redactTitle(String(s.title || '')),
                url: redactUrl(String(s.url || '')),
                cols: Number(s.cols) || 0,
                rows: Number(s.rows) || 0,
                mode: String(s.mode || ''),
                altScreen: !!s.altScreen,
                screen: String(s.screen || 'unknown'),
                visible: !!s.visible,
                confirmed: this.confirmed.has(key),
                browser: clientId,
                warnings: proto < 2 ? ['EXTENSION_OUTDATED'] : [],
              },
            });
          }
        } catch {
          // One unresponsive browser must not break the listing, and must not
          // drop its handles either (it did not prove the terminals went away).
          this.lastListPartial = true;
        }
      })
    );
    for (const [clientId, seen] of seenByClient) {
      if (!listed.has(clientId)) continue;
      this.registry.retainClient(clientId, seen);
      const prefix = `${clientId}:`;
      for (const key of Array.from(this.confirmed)) {
        if (key.startsWith(prefix) && !seen.has(key)) this.confirmed.delete(key);
      }
    }
    rows.sort(
      (a, b) =>
        a.target.clientId - b.target.clientId ||
        a.target.tabId - b.target.tabId ||
        a.target.frameId - b.target.frameId ||
        a.target.terminalId.localeCompare(b.target.terminalId, undefined, { numeric: true })
    );
    return rows.map((r) => r.info);
  }

  private browserFor(target: SessionTarget): WebSocket {
    const ws = this.clientById.get(target.clientId);
    if (!ws || !this.clients.has(ws)) {
      throw new StaleSessionError('STALE_SESSION: the browser that owns this session is disconnected. Open the tab again and call list_sessions.');
    }
    return ws;
  }

  async requestSession(session: string, method: string, params: any, timeoutMs = 5000, verify = false): Promise<any> {
    if (this.proxyMode) {
      // A proxy may only read. Writes have dedicated owner-side methods so a
      // generic forwarded request cannot become a second write path.
      if (method !== 'snapshot' && method !== 'list') {
        throw new Error('PROXY_READ_ONLY: only screen reads may be forwarded through requestSession.');
      }
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      return this.fwd('requestSession', { session, method, params, timeoutMs, verify }, timeoutMs + 3000);
    }
    const target = this.registry.resolve(session);
    const ws = this.browserFor(target);
    const result = await this.request(ws, method, { ...params, key: wireKey(target, this.clientProto.get(target.clientId) ?? 1) }, timeoutMs);
    // Only an explicit read_screen verification clears the uncertain state.
    // wait_for, listings, diagnostics and passive snapshots must not.
    if (method === 'snapshot' && verify) this.uncertain.delete(targetKey(target));
    return result;
  }

  private checkWritable(target: SessionTarget, isInterrupt: boolean): void {
    const key = targetKey(target);
    const lock = this.locks.get(key);
    if (lock) {
      if (lock.expiresAt <= Date.now()) {
        this.locks.delete(key);
        if (lock.state !== 'validating') this.uncertain.add(key);
      } else {
        // Only the caller owning the run may interrupt it; a live lock blocks
        // every other writer, including Ctrl+C.
        throw new Error(
          'SESSION_BUSY: another client is running a command in this session. Wait for it (read_screen / wait_for) before sending input.'
        );
      }
    }
    if (this.uncertain.has(key) && !isInterrupt) {
      throw new Error(
        'RUN_UNCERTAIN: the previous run in this session ended without a confirmed result. Call read_screen to verify the session; if a command is still running, send Ctrl+C with send_input (allowed).'
      );
    }
  }

  private acquire(target: SessionTarget, runId: string, callerId: number, timeoutMs: number, isInterrupt = false): void {
    const key = targetKey(target);
    this.checkWritable(target, isInterrupt);
    this.locks.set(key, {
      runId,
      callerId,
      state: 'validating',
      // A crashed owner must not leave a lock forever; the generous margin
      // covers a slow canvas keystroke dispatch.
      expiresAt: Date.now() + timeoutMs + 120000,
    });
  }

  private release(target: SessionTarget, runId: string): void {
    const key = targetKey(target);
    const lock = this.locks.get(key);
    if (lock && lock.runId === runId) this.locks.delete(key);
  }

  /** Run a command in the owner process so only one writer exists per terminal. */
  async runCommand(session: string, opts: RunOptions, callerId = 0): Promise<RunResult> {
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      const timeoutMs = Math.max(1, Number(opts?.timeoutMs) || 30000);
      const { onDispatched: _localHook, ...wireOpts } = opts;
      return (await this.fwd('runCommand', { session, opts: wireOpts }, timeoutMs + 30000)) as RunResult;
    }
    const target = this.registry.resolve(session);
    const runId = opts.runId ?? newRunId();
    const timeoutMs = Math.max(1, opts.timeoutMs || 30000);
    if (!this.confirmed.has(targetKey(target))) {
      throw new Error(
        'SHELL_UNCONFIRMED: this target has not been confirmed as a ready shell. Confirm it in the extension popup (「确认可写」) and retry. A normal buffer or a requested profile does not prove that a shell is ready.'
      );
    }
    this.acquire(target, runId, callerId, timeoutMs);
    try {
      const ws = this.browserFor(target);
      const key = wireKey(target, this.clientProto.get(target.clientId) ?? 1);
      const result = await runShellCommand(
        {
          ...opts,
          runId,
          onDispatched: () => {
            const lock = this.locks.get(targetKey(target));
            if (lock && lock.runId === runId) lock.state = 'dispatched';
          },
        },
        {
          snapshot: (view, timeout): Promise<RunnerSnapshot> =>
            this.request(
              ws,
              'snapshot',
              { scrollback: view.scrollback, ...(view.view ? { view: view.view } : {}), key },
              timeout
            ),
          send: (data, timeout) => this.request(ws, 'input', { data, key }, timeout),
          now: () => Date.now(),
          sleep,
        }
      );
      if (isUncertainResult(result)) this.uncertain.add(targetKey(target));
      return result;
    } finally {
      this.release(target, runId);
    }
  }

  /**
   * Run a command on behalf of the loopback SSH relay's exec channels (used by
   * local SSH clients for host monitoring). Same completion protocol and lease
   * as run_command, but no shell confirmation: the caller is the local user who
   * already authenticated with the pairing token.
   */
  async runRelayCommand(session: string, command: string, timeoutMs = 15000, callerId = 0): Promise<RunResult> {
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      return (await this.fwd('runRelayCommand', { session, command, timeoutMs }, Math.max(1, timeoutMs) + 30000)) as RunResult;
    }
    if (!command.trim()) throw new Error('COMMAND_EMPTY: the relay exec command is empty.');
    if (command.length > 8192) throw new Error('COMMAND_TOO_LONG: the relay exec command exceeds 8192 characters.');
    const target = this.registry.resolve(session);
    const runId = newRunId();
    this.acquire(target, runId, callerId, timeoutMs);
    try {
      const ws = this.browserFor(target);
      const key = wireKey(target, this.clientProto.get(target.clientId) ?? 1);
      const result = await runShellCommand(
        { command, timeoutMs, runId },
        {
          snapshot: (view, timeout): Promise<RunnerSnapshot> =>
            this.request(ws, 'snapshot', { scrollback: view.scrollback, ...(view.view ? { view: view.view } : {}), key }, timeout),
          send: (data, timeout) => this.request(ws, 'input', { data, key }, timeout),
          now: () => Date.now(),
          sleep,
        }
      );
      if (isUncertainResult(result)) this.uncertain.add(targetKey(target));
      return result;
    } finally {
      this.release(target, runId);
    }
  }

  async sendInputActions(session: string, actions: unknown, callerId = 0): Promise<any> {
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      return this.fwd('sendInputActions', { session, actions }, 15000);
    }
    const target = this.registry.resolve(session);
    const list = Array.isArray(actions) ? actions : [];
    const interrupt =
      list.length === 1 &&
      list[0]?.type === 'key' &&
      String(list[0]?.key || '').trim().toLowerCase() === 'ctrl+c';
    const opId = 'i' + crypto.randomBytes(8).toString('hex');
    this.acquire(target, opId, callerId, 12000, interrupt);
    try {
      const ws = this.browserFor(target);
      try {
        return await this.request(ws, 'actions', { actions: list, key: wireKey(target, this.clientProto.get(target.clientId) ?? 1) }, 12000);
      } catch (e: any) {
        const message = String(e?.message || e);
        if (!preSendErrorCode(message)) this.uncertain.add(targetKey(target));
        throw e;
      }
    } finally {
      this.release(target, opId);
    }
  }

  async sendInput(session: string, data: string, callerId = 0): Promise<any> {
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      return this.fwd('sendInput', { session, data }, 15000);
    }
    const target = this.registry.resolve(session);
    const interrupt = data === '\x03';
    // Direct input takes the same lease as commands: two callers must not
    // interleave keystrokes, and a caller waiting for a reply still holds it.
    const opId = 'i' + crypto.randomBytes(8).toString('hex');
    this.acquire(target, opId, callerId, 12000, interrupt);
    try {
      const ws = this.browserFor(target);
      try {
        return await this.request(ws, 'input', { data, key: wireKey(target, this.clientProto.get(target.clientId) ?? 1) }, 10000);
      } catch (e: any) {
        const message = String(e?.message || e);
        // A known pre-dispatch refusal means nothing was sent. Anything else
        // may have reached the terminal, so freeze further writes until an
        // explicit read_screen verification.
        if (!preSendErrorCode(message)) this.uncertain.add(targetKey(target));
        throw e;
      }
    } finally {
      this.release(target, opId);
    }
  }
}
