// Extension action popup: bridge status, active page info, all detected
// terminals across tabs/frames, and inline pairing settings.
(() => {
  const $ = (id: string) => document.getElementById(id) as HTMLElement;
  const dot = $('dot');
  const statusEl = $('status');
  const pageTitle = $('page-title');
  const pageUrl = $('page-url');
  const statsEl = $('stats');
  const termList = $('term-list');
  const termCount = $('term-count');
  const diagEl = $('diag');
  const portEl = $('port') as HTMLInputElement;
  const tokenEl = $('token') as HTMLInputElement;
  const saveEl = $('save') as HTMLButtonElement;
  const msgEl = $('msg');
  const refreshEl = $('refresh') as HTMLButtonElement;
  const optionsEl = $('options') as HTMLButtonElement;
  const bindingStateEl = $('binding-state');
  const bindStartEl = $('bind-start') as HTMLButtonElement;
  const bindClearEl = $('bind-clear') as HTMLButtonElement;
  const relayStateEl = $('relay-state');
  const relayCommandEl = $('relay-command');
  const relayCopyCmdEl = $('relay-copy-cmd') as HTMLButtonElement;
  const relayCopyPassEl = $('relay-copy-pass') as HTMLButtonElement;
  const relayMsgEl = $('relay-msg');
  const relayOpenEls = Array.from(document.querySelectorAll('.relay-open')) as HTMLButtonElement[];

  interface RelayState {
    connected: boolean;
    enabled: boolean;
    port: number;
    clients: number;
    token: string;
  }
  let relay: RelayState = { connected: false, enabled: false, port: 0, clients: 0, token: '' };
  const RELAY_DEFAULT_PORT = 47654;

  function sshCommand(port: number): string {
    return `ssh -p ${port} relay@127.0.0.1`;
  }

  // Deep links only carry host metadata (never the password); each tool decides
  // whether it has the scheme registered. The copied command always works.
  function schemeUrl(scheme: string, port: number): string {
    if (scheme === 'wterm') {
      return `wterm://connect?host=127.0.0.1&port=${port}&username=relay&name=Web%20Terminal%20Relay`;
    }
    return `${scheme}://relay@127.0.0.1:${port}`;
  }

  function flashRelay(text: string): void {
    relayMsgEl.textContent = text;
    setTimeout(() => {
      if (relayMsgEl.textContent === text) relayMsgEl.textContent = '';
    }, 1400);
  }

  function copyRelay(text: string, label: string): void {
    if (!text) return;
    const done = () => flashRelay(label);
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        done();
      } catch {}
      ta.remove();
    };
    try {
      navigator.clipboard.writeText(text).then(done, fallback);
    } catch {
      fallback();
    }
  }

  function updateRelayButtons(): void {
    const ready = relay.connected && relay.enabled && relay.port > 0;
    relayCopyCmdEl.disabled = !ready;
    relayCopyPassEl.disabled = !relay.token;
    for (const b of relayOpenEls) b.disabled = !ready;
  }

  function refreshRelay(): void {
    try {
      chrome.runtime.sendMessage({ type: 'relayInfo' }, (r: any) => {
        if (chrome.runtime.lastError || !r) return;
        relay = {
          connected: !!r.connected,
          enabled: !!r.enabled,
          port: Number(r.port) || 0,
          clients: Number(r.clients) || 0,
          token: String(r.token || ''),
        };
        if (!relay.connected) {
          relayStateEl.textContent = '等待 MCP server：server 启动后会自动监听 127.0.0.1。';
        } else if (!relay.enabled) {
          relayStateEl.textContent = `中转未启用（端口 ${relay.port || '?'}）：config.json 里 relayEnabled=false，或端口被占用。`;
        } else {
          relayStateEl.textContent = `已监听 127.0.0.1:${relay.port}，等待本地 SSH 客户端连接`;
        }
        relayCommandEl.textContent = sshCommand(relay.port || RELAY_DEFAULT_PORT);
        updateRelayButtons();
      });
    } catch {}
  }

  let currentTabId: number | null = null;
  let currentPrefix = '';
  let hasBinding = false;

  function updateBindButtons(): void {
    bindStartEl.disabled = currentTabId == null;
    bindClearEl.disabled = !currentPrefix || !hasBinding;
  }

  function renderBinding(binding: { pathPrefix?: string; input?: boolean } | null, note?: string): void {
    hasBinding = !!binding;
    updateBindButtons();
    if (!currentPrefix) {
      bindingStateEl.textContent = '当前页面不支持手动绑定（仅 http/https）';
      return;
    }
    if (binding) {
      bindingStateEl.textContent = `已绑定${binding.input ? ' · 输入框已绑定' : ' · 仅读屏'}（${binding.pathPrefix || currentPrefix}）`;
    } else {
      bindingStateEl.textContent = note || '未绑定：点击下方按钮，然后在页面上点选终端输出区域';
    }
  }

  function refreshBinding(): void {
    if (!currentPrefix) {
      renderBinding(null);
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: 'bindingStatus', url: currentPrefix }, (r: any) => {
        if (chrome.runtime.lastError || !r) return;
        renderBinding(r.binding || null, r.lastBindingError ? `上次绑定失败：${r.lastBindingError}` : undefined);
      });
    } catch {}
  }

  interface PopupTerm {
    id: string;
    mode: string;
    cols: number;
    rows: number;
    altScreen: boolean;
    visible: boolean;
    confirmed?: boolean;
  }
  interface PopupFrame {
    tabId: number;
    frameId: number;
    url: string;
    title: string;
    terminals: PopupTerm[];
  }
  interface PopupData {
    connected: boolean;
    configured: boolean;
    port: number;
    frames: PopupFrame[];
    version?: string;
    lastFailure?: { method: string; code: string; at: number } | null;
  }

  function el(tag: string, cls?: string, text?: string): HTMLElement {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function renderState(d: PopupData): void {
    const state = d.connected ? 'ok' : d.configured ? 'wait' : 'off';
    dot.className = 'dot ' + state;
    statusEl.textContent = d.connected
      ? `已连接 127.0.0.1:${d.port}`
      : d.configured
        ? `等待 MCP server（127.0.0.1:${d.port}）`
        : '未配置：在下方填入 port 和 token';
    statusEl.title = statusEl.textContent;
    const frames = (d.frames || []).filter((f) => f.terminals && f.terminals.length);
    const total = frames.reduce((a, f) => a + f.terminals.length, 0);
    statsEl.textContent = `已注入 ${d.frames.length} 个页面框架 · 探测到 ${total} 个终端`;
    termCount.textContent = String(total);
    const modeCounts = new Map<string, number>();
    for (const f of d.frames || []) for (const t of f.terminals || []) modeCounts.set(t.mode, (modeCounts.get(t.mode) || 0) + 1);
    const modeText = Array.from(modeCounts)
      .map(([mode, n]) => `${mode}×${n}`)
      .join(' ') || '无';
    const failure = d.lastFailure ? `${d.lastFailure.method || '?'} → ${d.lastFailure.code}` : '无';
    const version = d.version || (typeof chrome.runtime.getManifest === 'function' ? chrome.runtime.getManifest().version : '?');
    // Diagnostics: counts and error codes only, never page or terminal text.
    diagEl.textContent = `扩展 v${version} · 注入 ${(d.frames || []).length} 个框架 · 终端 ${total}（${modeText}） · 上次失败：${failure}`;
    termList.textContent = '';
    if (!total) {
      termList.appendChild(
        el(
          'div',
          'empty',
          d.frames.length
            ? '未探测到终端。打开堡垒机会话页后会自动出现。'
            : '尚未注入页面：刷新目标页；若仍为 0，请在 edge://extensions 把本扩展的站点访问设为「在所有网站上」。'
        )
      );
      return;
    }
    frames.sort((a, b) => a.tabId - b.tabId || a.frameId - b.frameId);
    for (const f of frames) {
      const card = el('div', 'frame');
      const t = el('div', 'frame-title', f.title || '(无标题)');
      t.title = f.title || '';
      const u = el('div', 'frame-url', f.url || '');
      u.title = f.url || '';
      card.append(t, u);
      for (const term of f.terminals) {
        const row = el('div', 'term');
        row.append(el('span', 'tag ' + term.mode, term.mode), el('span', 'tid', term.id), el('span', 'dims', term.cols && term.rows ? `${term.cols}×${term.rows}` : '?'));
        if (term.altScreen) row.appendChild(el('span', 'flag', 'alt'));
        if (!term.visible) row.appendChild(el('span', 'flag dim', 'hidden'));
        if (term.confirmed) {
          const ok = el('span', 'flag ok', '已确认');
          ok.title = '该终端已被用户确认为可执行命令的目标';
          row.appendChild(ok);
        } else {
          const btn = el('button', 'flag', '确认可写') as HTMLButtonElement;
          btn.type = 'button';
          btn.title = '确认这个终端当前是可执行命令的普通 shell；确认只对当前文档和目标代次有效';
          btn.addEventListener('click', () => {
            btn.disabled = true;
            btn.textContent = '确认中…';
            try {
              chrome.runtime.sendMessage(
                { type: 'confirmTerminal', tabId: f.tabId, frameId: f.frameId, terminalId: term.id },
                (r: any) => {
                  if (chrome.runtime.lastError || !r || !r.ok) {
                    btn.disabled = false;
                    btn.textContent = '确认可写';
                    btn.title = (r && r.error) || '确认失败';
                    return;
                  }
                  btn.textContent = '已确认';
                  btn.className = 'flag ok';
                  btn.disabled = true;
                  refresh();
                }
              );
            } catch {
              btn.disabled = false;
              btn.textContent = '确认可写';
            }
          });
          row.appendChild(btn);
        }
        card.appendChild(row);
      }
      termList.appendChild(card);
    }
  }

  bindStartEl.addEventListener('click', () => {
    if (currentTabId == null || !currentPrefix) return;
    bindStartEl.disabled = true;
    bindStartEl.textContent = '等待页面点选…';
    renderBinding(hasBinding ? { pathPrefix: currentPrefix, input: false } : null, '已开始：请在页面上点选终端输出区域（Esc 取消）');
    try {
      chrome.runtime.sendMessage({ type: 'startBinding', tabId: currentTabId }, (r: any) => {
        bindStartEl.textContent = '点选终端区域';
        bindStartEl.disabled = false;
        if (chrome.runtime.lastError || !r) return;
        if (r.ok) {
          const rows = r.binding?.rows ? `，${r.binding.rows} 行` : '';
          renderBinding({ pathPrefix: r.binding?.pathPrefix, input: !!r.binding?.input }, `绑定成功${rows}${r.binding?.input ? '，输入框已绑定' : '，仅读屏'}`);
        } else {
          const err = String(r.error || '未知错误');
          renderBinding(null, /^已取消/.test(err) ? err : '绑定失败：' + err);
        }
        refresh();
      });
    } catch {}
  });

  bindClearEl.addEventListener('click', () => {
    if (!currentPrefix) return;
    try {
      chrome.runtime.sendMessage({ type: 'clearBinding', pathPrefix: currentPrefix }, () => {
        renderBinding(null, '已清除本站绑定');
        refresh();
      });
    } catch {}
  });

  relayCopyCmdEl.addEventListener('click', () => copyRelay(sshCommand(relay.port || RELAY_DEFAULT_PORT), '已复制命令'));
  relayCopyPassEl.addEventListener('click', () => copyRelay(relay.token, '已复制密码'));
  for (const btn of relayOpenEls) {
    btn.addEventListener('click', () => {
      if (!relay.enabled || !relay.port) return;
      const url = schemeUrl(String(btn.dataset.scheme || 'ssh'), relay.port);
      try {
        window.location.href = url;
      } catch {
        try {
          window.open(url, '_blank');
        } catch {}
      }
    });
  }

  function refresh(): void {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const t = tabs && tabs[0];
        if (!t) return;
        currentTabId = t.id ?? null;
        try {
          const u = new URL(t.url || '');
          const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
          currentPrefix = u.protocol === 'http:' || u.protocol === 'https:' ? u.origin + path : '';
        } catch {
          currentPrefix = '';
        }
        pageTitle.textContent = t.title || '(无标题)';
        pageUrl.textContent = t.url || '';
        pageUrl.title = t.url || '';
        refreshBinding();
      });
    } catch {}
    try {
      chrome.runtime.sendMessage({ type: 'popup' }, (d: PopupData) => {
        if (chrome.runtime.lastError || !d) return;
        renderState(d);
      });
    } catch {}
    refreshRelay();
  }

  chrome.storage.local.get(['port', 'token'], (r) => {
    if (!portEl.value) portEl.value = r.port ? String(r.port) : '47653';
    if (!tokenEl.value) tokenEl.value = r.token ? String(r.token) : '';
  });

  saveEl.addEventListener('click', () => {
    const port = Number(portEl.value) || 47653;
    const token = tokenEl.value.trim();
    chrome.storage.local.set({ port, token }, () => {
      msgEl.textContent = '已保存';
      setTimeout(() => {
        msgEl.textContent = '';
        refresh();
      }, 900);
      refresh();
    });
  });

  refreshEl.addEventListener('click', refresh);
  optionsEl.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });

  refresh();
  setInterval(refresh, 1500);
})();
