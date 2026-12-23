// Isolated-world content script: thin bridge between the MAIN-world page hook
// (via window.postMessage) and the background service worker (via a Port).
//
// MV3 service workers are stopped aggressively, which disconnects this Port.
// Reconnect with backoff and re-announce so the frame is registered again; stop
// silently once the extension context itself is gone (needs a page reload).
(() => {
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number }>();
  let seq = 1;
  let port: chrome.runtime.Port | null = null;
  let announced = 0;
  let retryMs = 250;
  let revoked = false;
  // Identifies this document instance. A reload/navigation produces a new id,
  // so handles issued for the previous document can be invalidated.
  const documentId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__wsm !== 'res') return;
    const p = pending.get(d.id);
    if (!p) return;
    pending.delete(d.id);
    clearTimeout(p.timer);
    if (d.ok) p.resolve(d.result);
    else p.reject(new Error(String(d.error || 'page error')));
  });

  function callMain(method: string, params: any, timeoutMs: number): Promise<any> {
    if (revoked) return Promise.reject(new Error('this site is no longer authorized'));
    return new Promise((resolve, reject) => {
      const id = seq++;
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error('page hook did not respond (is the page hook injected in this frame?)'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      window.postMessage({ __wsm: 'req', id, method, params }, '*');
    });
  }

  function announce(terminals: number): void {
    announced = terminals;
    try {
      port?.postMessage({ type: 'hello', terminals, documentId, url: location.href, title: document.title });
    } catch {}
  }

  function scheduleReconnect(): void {
    if (revoked) return;
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, 5000);
    window.setTimeout(connect, delay);
  }

  function connect(): void {
    if (revoked) return;
    let p: chrome.runtime.Port;
    try {
      p = chrome.runtime.connect({ name: 'wsm-frame' });
    } catch {
      // Extension context invalidated (update/reload): retrying cannot help.
      return;
    }
    port = p;
    retryMs = 250;
    p.onMessage.addListener((msg: any) => {
      if (msg?.type === 'revoke') {
        revoked = true;
        try {
          p.disconnect();
        } catch {}
        return;
      }
      if (!msg || msg.type !== 'req') return;
      const timeout = msg.method === 'snapshot' ? 2000 : msg.method === 'pick' ? 180000 : msg.method === 'cancelPick' ? 3000 : msg.method === 'actions' ? 15000 : 8000;
      callMain(String(msg.method), msg.params || {}, timeout).then(
        (result) => {
          try {
            p.postMessage({ type: 'res', id: msg.id, ok: true, result });
          } catch {}
        },
        (e: any) => {
          try {
            p.postMessage({ type: 'res', id: msg.id, ok: false, error: String(e?.message || e) });
          } catch {}
        }
      );
    });
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      port = null;
      void chrome.runtime.lastError;
      scheduleReconnect();
    });
    // Re-register with the (possibly restarted) background worker.
    announce(announced);
  }

  connect();

  // SPA routes change location.href without a reload. Re-announce so the
  // background can re-check the exact document path (manual bindings are
  // path-scoped) and stale handles stop resolving.
  let lastUrl = location.href;
  setInterval(() => {
    if (revoked || location.href === lastUrl) return;
    lastUrl = location.href;
    announce(announced);
  }, 1000);

  // The MAIN-world script is declared first in the manifest but give it a beat.
  (async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const r = await callMain('list', {}, 1200);
        announce(Array.isArray(r?.terminals) ? r.terminals.length : 0);
        return;
      } catch {
        await new Promise((res) => setTimeout(res, 300));
      }
    }
    announce(0);
  })();
})();
