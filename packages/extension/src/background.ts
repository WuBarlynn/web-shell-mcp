// Background service worker: holds a WebSocket to the local MCP server bridge
// and routes JSON-RPC-ish requests to per-frame content-script ports.
(() => {
interface FrameConn {
  port: chrome.runtime.Port;
  tabId: number;
  frameId: number;
  /** Random id minted by this document's content script instance. */
  docId: string;
  url: string;
  title: string;
  terminals: number;
  pending: Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number }>;
}

const PING_MS = 20000;
const cfg = { port: 47653, token: '' };
const frames = new Map<string, FrameConn>();
let ws: WebSocket | null = null;
let welcomed = false;
let connGen = 0;
let reconnectTimer: number | null = null;
let frameSeq = 0;

function loadCfg(): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.get(['port', 'token'], (r) => {
      const p = Number(r.port);
      cfg.port = p > 0 && p < 65536 ? p : 47653;
      cfg.token = String(r.token || '');
      resolve();
    });
  });
}

// Content scripts are only injected into origins the user explicitly approved
// (optional_host_permissions + chrome.permissions.request in the popup). Nothing
// is statically registered, so unauthorized sites get no hook, no scanning and
// no Canvas patches.
const SCRIPT_IDS = ['wsm-page-hook', 'wsm-content'];

async function syncScripts(): Promise<void> {
  try {
    const perms = await chrome.permissions.getAll();
    const origins = (perms.origins || []).filter((o) => /^https?:\/\//.test(o));
    const registered = await chrome.scripting.getRegisteredContentScripts();
    const ids = registered.map((s) => s.id).filter((id) => SCRIPT_IDS.includes(id));
    if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
    if (!origins.length) return;
    await chrome.scripting.registerContentScripts([
      {
        id: 'wsm-page-hook',
        matches: origins,
        js: ['dist/page-hook.js'],
        runAt: 'document_start',
        allFrames: true,
        matchOriginAsFallback: true,
        world: 'MAIN',
        persistAcrossSessions: true,
      },
      {
        id: 'wsm-content',
        matches: origins,
        js: ['dist/content.js'],
        runAt: 'document_start',
        allFrames: true,
        matchOriginAsFallback: true,
        persistAcrossSessions: true,
      },
    ]);
  } catch (e) {
    console.warn('[web-shell-mcp] could not sync content scripts:', e);
  }
}

function revokeExistingFrames(): void {
  // Already-injected scripts cannot be unpatched; close their port so no reads
  // or writes can reach the extension until the page is reloaded.
  for (const fc of frames.values()) {
    try {
      fc.port.postMessage({ type: 'revoke' });
    } catch {}
  }
}

function frameRpc(fc: FrameConn, method: string, params: any, timeoutMs: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const id = ++frameSeq;
    const timer = setTimeout(() => {
      fc.pending.delete(id);
      reject(new Error('page did not respond in time'));
    }, timeoutMs) as unknown as number;
    fc.pending.set(id, { resolve, reject, timer });
    try {
      fc.port.postMessage({ type: 'req', id, method, params });
    } catch (e: any) {
      fc.pending.delete(id);
      clearTimeout(timer);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

function send(obj: any): void {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(obj));
    } catch {}
  }
}

async function handleReq(m: { id: string; method: string; params: any }): Promise<void> {
  try {
    if (m.method === 'list') {
      const ports = Array.from(frames.values());
      const parts = await Promise.all(
        ports.map(async (fc) => {
          // Do not expose a frame before the content script announced its
          // document id; otherwise a session handle could be issued for an
          // identity we cannot invalidate on navigation.
          if (!fc.docId) return [];
          try {
            const r = await frameRpc(fc, 'list', {}, 2500);
            const list = Array.isArray(r?.terminals) ? r.terminals : [];
            return list.map((t: any) => ({
              // docId invalidates the id when the document is replaced.
              key: `${fc.tabId}:${fc.frameId}:${fc.docId}:${t.id}`,
              tabId: fc.tabId,
              frameId: fc.frameId,
              url: r?.url || fc.url,
              title: r?.title || fc.title,
              cols: t.cols,
              rows: t.rows,
              mode: t.mode,
              altScreen: !!t.altScreen,
              screen: String(t.screen || 'unknown'),
              visible: !!t.visible,
            }));
          } catch {
            return [];
          }
        })
      );
      send({ type: 'res', id: m.id, ok: true, result: { sessions: parts.flat() } });
    } else if (m.method === 'snapshot' || m.method === 'input') {
      const key = String(m.params?.key || '');
      const km = /^(\d+):(\d+):([A-Za-z0-9_-]{0,64}):(t\d+)$/.exec(key);
      if (!km) throw new Error('bad terminal key');
      const fc = frames.get(`${km[1]}:${km[2]}`);
      if (!fc) throw new Error('terminal frame is gone (tab closed, navigated, or iframe removed) — call list_sessions again');
      if (km[3] && fc.docId && km[3] !== fc.docId) {
        throw new Error('the document was reloaded or replaced — call list_sessions again');
      }
      const { key: _key, ...rest } = m.params;
      const result = await frameRpc(fc, m.method, { ...rest, id: km[4] }, m.method === 'snapshot' ? 4000 : 10000);
      send({ type: 'res', id: m.id, ok: true, result });
    } else {
      throw new Error('unknown method ' + m.method);
    }
  } catch (e: any) {
    send({ type: 'res', id: m.id, ok: false, error: String(e?.message || e) });
  }
}

function scheduleReconnect(ms: number): void {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, ms) as unknown as number;
}

function connect(): void {
  if (!cfg.token) return;
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const gen = ++connGen;
  welcomed = false;
  let sock: WebSocket;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${cfg.port}`);
  } catch {
    scheduleReconnect(2000);
    return;
  }
  ws = sock;
  sock.onopen = () => {
    if (gen !== connGen) return;
    sock.send(JSON.stringify({ type: 'hello', token: cfg.token, proto: 2 }));
  };
  sock.onmessage = (ev) => {
    if (gen !== connGen) return;
    let m: any;
    try {
      m = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (m?.type === 'welcome') {
      welcomed = true;
    } else if (m?.type === 'req') {
      void handleReq(m);
    }
  };
  sock.onclose = () => {
    if (gen !== connGen) return;
    ws = null;
    welcomed = false;
    scheduleReconnect(2000);
  };
  sock.onerror = () => {
    try {
      sock.close();
    } catch {}
  };
}

function reconnectNow(): void {
  connGen++;
  welcomed = false;
  const old = ws;
  ws = null;
  try {
    old?.close();
  } catch {}
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connect();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'wsm-frame') return;
  const tabId = port.sender?.tab?.id;
  if (tabId == null) return;
  const frameId = port.sender?.frameId ?? 0;
  const key = `${tabId}:${frameId}`;
  const fc: FrameConn = {
    port,
    tabId,
    frameId,
    docId: '',
    url: port.sender?.url || '',
    title: '',
    terminals: 0,
    pending: new Map(),
  };
  frames.set(key, fc);
  connect();
  port.onMessage.addListener((m: any) => {
    if (!m) return;
    if (m.type === 'hello') {
      fc.url = String(m.url || fc.url);
      fc.title = String(m.title || '');
      fc.docId = String(m.documentId || fc.docId || '');
      fc.terminals = Number(m.terminals) || 0;
    } else if (m.type === 'res') {
      const p = fc.pending.get(m.id);
      if (!p) return;
      fc.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(String(m.error || 'frame error')));
    }
  });
  port.onDisconnect.addListener(() => {
    // A frame can reconnect before the previous Port's disconnect arrives; only
    // remove the registry entry when this Port is still the active one.
    if (frames.get(key) === fc) frames.delete(key);
    for (const p of fc.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('frame disconnected'));
    }
    fc.pending.clear();
  });
});

chrome.runtime.onMessage.addListener((msg: any, sender, sendResponse) => {
  if (msg?.type === 'status') {
    sendResponse({
      connected: welcomed && !!ws && ws.readyState === 1,
      port: cfg.port,
      configured: !!cfg.token,
      frames: frames.size,
    });
    return true;
  }
  if (msg?.type === 'popup') {
    const frameList = Array.from(frames.values());
    Promise.all(
      frameList.map(async (fc) => {
        try {
          const r = await frameRpc(fc, 'list', {}, 1500);
          return {
            tabId: fc.tabId,
            frameId: fc.frameId,
            url: r?.url || fc.url,
            title: r?.title || fc.title,
            terminals: Array.isArray(r?.terminals) ? r.terminals : [],
          };
        } catch {
          return { tabId: fc.tabId, frameId: fc.frameId, url: fc.url, title: fc.title, terminals: [] };
        }
      })
    ).then((out) => {
      sendResponse({
        connected: welcomed && !!ws && ws.readyState === 1,
        configured: !!cfg.token,
        port: cfg.port,
        frames: out,
      });
    });
    return true;
  }
  return false;
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.port || changes.token) {
    void loadCfg().then(() => reconnectNow());
  }
});

chrome.permissions.onAdded.addListener(() => {
  void syncScripts();
});
chrome.permissions.onRemoved.addListener(() => {
  revokeExistingFrames();
  void syncScripts();
});
chrome.runtime.onInstalled.addListener(() => {
  void syncScripts();
});
chrome.runtime.onStartup.addListener(() => {
  void syncScripts();
});

// MV3 keepalive: WS traffic extends the service-worker lifetime on Chrome 116+;
// the getPlatformInfo call is a cheap nudge for older builds.
setInterval(() => {
  if (ws && ws.readyState === 1) {
    try {
      ws.send(JSON.stringify({ type: 'ping' }));
    } catch {}
  }
  try {
    chrome.runtime.getPlatformInfo(() => {});
  } catch {}
}, PING_MS);

void loadCfg().then(() => connect());
void syncScripts();
})();
