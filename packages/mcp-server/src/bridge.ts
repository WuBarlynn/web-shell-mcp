import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

export interface SessionInfo {
  session: string;
  title: string;
  url: string;
  cols: number;
  rows: number;
  mode: string;
  altScreen: boolean;
  visible: boolean;
  browser: number;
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

function tokenMatches(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// One process owns the bridge port ("primary"). If several MCP clients launch
// the server at once, the extra processes attach to the owner as proxies and
// forward tool requests over the same WebSocket. If the owner goes away, a
// proxy promotes itself back to primary so the remaining clients keep working.
export class Bridge {
  private wss?: WebSocketServer;
  private clients = new Map<WebSocket, number>();
  private clientById = new Map<number, WebSocket>();
  private pending = new Map<string, Pending>();
  private seq = 0;
  private nextClientId = 1;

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
      const wss = new WebSocketServer({ host: '127.0.0.1', port: this.port });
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
          if (!isPeer) {
            const id = this.nextClientId++;
            this.clients.set(ws, id);
            this.clientById.set(id, ws);
          }
          ws.send(JSON.stringify({ type: 'welcome', role: isPeer ? 'peer' : 'owner', clientId: this.clients.get(ws) }));
        } else {
          ws.close(4001, 'unauthorized');
        }
        return;
      }
      if (m?.type === 'res') {
        const p = this.pending.get(String(m.id));
        if (!p) return;
        this.pending.delete(String(m.id));
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result);
        else p.reject(new Error(String(m.error || 'browser error')));
      } else if (m?.type === 'fwd') {
        void this.handleFwd(ws, m);
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      const cid = this.clients.get(ws);
      this.clients.delete(ws);
      if (cid !== undefined) this.clientById.delete(cid);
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
        result = await this.requestSession(String(m.params?.session), String(m.params?.method), m.params?.params, Number(m.params?.timeoutMs) || 5000);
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
        ws.send(JSON.stringify({ type: 'hello', token: this.token, role: 'peer' }));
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

  async listSessions(): Promise<SessionInfo[]> {
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      const r = await this.fwd('listSessions', {}, 6000);
      this.lastKnownClients = Number(r?.clients) || 0;
      return (r?.sessions || []) as SessionInfo[];
    }
    const entries = Array.from(this.clients.entries());
    const out: SessionInfo[] = [];
    await Promise.all(
      entries.map(async ([ws, clientId]) => {
        try {
          const r = await this.request(ws, 'list', {}, 3500);
          for (const s of r?.sessions || []) {
            out.push({
              session: `c${clientId}:${s.key}`,
              title: String(s.title || ''),
              url: String(s.url || ''),
              cols: Number(s.cols) || 0,
              rows: Number(s.rows) || 0,
              mode: String(s.mode || ''),
              altScreen: !!s.altScreen,
              visible: !!s.visible,
              browser: clientId,
            });
          }
        } catch {
          // one unresponsive browser must not break the listing
        }
      })
    );
    out.sort((a, b) => a.session.localeCompare(b.session, undefined, { numeric: true }));
    return out;
  }

  async requestSession(session: string, method: string, params: any, timeoutMs = 5000): Promise<any> {
    if (this.proxyMode) {
      if (!this.proxyWs) throw new Error('bridge owner is reconnecting; retry in a moment');
      return this.fwd('requestSession', { session, method, params, timeoutMs }, timeoutMs + 3000);
    }
    const m = /^c(\d+):(\d+:\d+:t\d+)$/.exec(session);
    if (!m) throw new Error(`malformed session id "${session}" (use ids returned by list_sessions)`);
    const ws = this.clientById.get(Number(m[1]));
    if (!ws || !this.clients.has(ws)) {
      throw new Error(`the browser owning session ${session} is disconnected — open/reload the bastion tab and call list_sessions again`);
    }
    return this.request(ws, method, { ...params, key: m[2] }, timeoutMs);
  }
}
