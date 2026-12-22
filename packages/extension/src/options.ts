(() => {
  const portEl = document.getElementById('port') as HTMLInputElement;
  const tokenEl = document.getElementById('token') as HTMLInputElement;
  const msgEl = document.getElementById('msg') as HTMLSpanElement;
  const statusEl = document.getElementById('status') as HTMLDivElement;
  const saveEl = document.getElementById('save') as HTMLButtonElement;

  chrome.storage.local.get(['port', 'token'], (r) => {
    if (r.port) portEl.value = String(r.port);
    if (r.token) tokenEl.value = String(r.token);
  });

  saveEl.addEventListener('click', () => {
    const port = Number(portEl.value) || 47653;
    const token = tokenEl.value.trim();
    chrome.storage.local.set({ port, token }, () => {
      msgEl.textContent = 'Saved';
      setTimeout(() => (msgEl.textContent = ''), 1500);
      refreshStatus();
    });
  });

  function refreshStatus(): void {
    chrome.runtime.sendMessage({ type: 'status' }, (s: any) => {
      if (chrome.runtime.lastError || !s) {
        statusEl.textContent = 'background not reachable';
        return;
      }
      if (!s.configured) {
        statusEl.textContent = 'Not configured yet: paste port and token, then Save.';
      } else if (s.connected) {
        statusEl.textContent = `Connected to MCP server on 127.0.0.1:${s.port} · ${s.frames} frame(s) with page hooks`;
      } else {
        statusEl.textContent = `Configured (port ${s.port}), waiting for the MCP server to listen on 127.0.0.1:${s.port}… · ${s.frames} frame(s) with page hooks`;
      }
    });
  }

  refreshStatus();
  setInterval(refreshStatus, 2000);
})();
