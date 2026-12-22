// Isolated-world content script: thin bridge between the MAIN-world page hook
// (via window.postMessage) and the background service worker (via a Port).
(() => {
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number }>();
  let seq = 1;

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

  const port = chrome.runtime.connect({ name: 'wsm-frame' });

  port.onMessage.addListener((msg: any) => {
    if (!msg || msg.type !== 'req') return;
    const timeout = msg.method === 'snapshot' ? 2000 : 8000;
    callMain(String(msg.method), msg.params || {}, timeout).then(
      (result) => port.postMessage({ type: 'res', id: msg.id, ok: true, result }),
      (e: any) => port.postMessage({ type: 'res', id: msg.id, ok: false, error: String(e?.message || e) })
    );
  });

  function announce(terminals: number): void {
    try {
      port.postMessage({ type: 'hello', terminals, url: location.href, title: document.title });
    } catch {}
  }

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
