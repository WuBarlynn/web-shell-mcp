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

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

function tokenMatches(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export class Bridge {
  private wss?: WebSocketServer;
  private clients = new Map<WebSocket, number>();
  private clientById = new Map<number, WebSocket>();
  private pending = new Map<string, Pending>();
  private seq = 0;
  private nextClientId = 1;

  constructor(
    private port: number,
    private token: string
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: '127.0.0.1', port: this.port });
      this.wss = wss;
      wss.once('listening', () => resolve());
      wss.once('error', (err) => reject(err));
      wss.on('connection', (ws) => this.onConnection(ws));
    });
  }

  close(): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('bridge closed'));
    }
    this.pending.clear();
    this.wss?.close();
  }

  get clientCount(): number {
    return this.clients.size;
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
          const id = this.nextClientId++;
          this.clients.set(ws, id);
          this.clientById.set(id, ws);
          ws.send(JSON.stringify({ type: 'welcome', clientId: id }));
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
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clearInterval(pingTimer);
      const cid = this.clients.get(ws);
      this.clients.delete(ws);
      if (cid !== undefined) this.clientById.delete(cid);
    });
    ws.on('error', () => {});
  }

  private request(ws: WebSocket, method: string, params: any, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = String(++this.seq);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`browser did not answer "${method}" within ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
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
    const m = /^c(\d+):(\d+:\d+:t\d+)$/.exec(session);
    if (!m) throw new Error(`malformed session id "${session}" (use ids returned by list_sessions)`);
    const ws = this.clientById.get(Number(m[1]));
    if (!ws || !this.clients.has(ws)) {
      throw new Error(`the browser owning session ${session} is disconnected — open/reload the bastion tab and call list_sessions again`);
    }
    return this.request(ws, method, { ...params, key: m[2] }, timeoutMs);
  }
}
