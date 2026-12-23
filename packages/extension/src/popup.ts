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
  const siteEl = $('site');
  const siteStateEl = $('site-state');
  const grantEl = $('grant') as HTMLButtonElement;
  const revokeEl = $('revoke') as HTMLButtonElement;
  const bindingStateEl = $('binding-state');
  const bindStartEl = $('bind-start') as HTMLButtonElement;
  const bindClearEl = $('bind-clear') as HTMLButtonElement;

  let sitePattern: string | null = null;
  let siteLabel = '';
  let siteGranted = false;
  let currentTabId: number | null = null;
  let currentPrefix = '';
  let hasBinding = false;

  function updateBindButtons(): void {
    bindStartEl.disabled = !siteGranted || !currentPrefix;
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
        renderBinding(r.binding || null);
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
      termList.appendChild(el('div', 'empty', d.frames.length ? '未探测到终端。打开堡垒机会话页后会自动出现。' : '等待页面加载…'));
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

  function patternFor(url: string): { pattern: string; label: string } | null {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      // Chrome match patterns do not take a port; the pattern covers all ports.
      return { pattern: `${u.protocol}//${u.hostname}/*`, label: `${u.protocol}//${u.host}` };
    } catch {
      return null;
    }
  }

  function renderSite(granted: boolean | null, note?: string): void {
    siteGranted = granted === true;
    siteEl.textContent = siteLabel || '当前页面不支持站点授权（仅 http/https）';
    siteEl.title = siteEl.textContent;
    const state = granted === null ? '未授权（不注入任何脚本）' : granted ? '已授权：本页会注入终端钩子' : '未授权（不注入任何脚本）';
    siteStateEl.textContent = note || state;
    grantEl.disabled = !sitePattern || granted === true;
    revokeEl.disabled = !sitePattern || granted !== true;
    updateBindButtons();
  }

  function refreshSite(): void {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const t = tabs && tabs[0];
        const site = t?.url ? patternFor(t.url) : null;
        sitePattern = site ? site.pattern : null;
        siteLabel = site ? site.label : '';
        if (!sitePattern) {
          renderSite(null);
          return;
        }
        chrome.permissions.contains({ origins: [sitePattern] }, (granted) => {
          if (chrome.runtime.lastError) {
            renderSite(null, '无法读取授权状态：' + chrome.runtime.lastError.message);
            return;
          }
          renderSite(!!granted);
        });
      });
    } catch {
      renderSite(null);
    }
  }

  grantEl.addEventListener('click', () => {
    if (!sitePattern) return;
    // Must be called from this click handler so the user gesture is preserved.
    chrome.permissions.request({ origins: [sitePattern] }, (granted) => {
      if (chrome.runtime.lastError) {
        renderSite(null, '授权失败：' + chrome.runtime.lastError.message);
        return;
      }
      renderSite(!!granted, granted ? '已授权，请刷新页面以注入终端钩子' : '未授权');
    });
  });

  revokeEl.addEventListener('click', () => {
    if (!sitePattern) return;
    chrome.permissions.remove({ origins: [sitePattern] }, (removed) => {
      if (chrome.runtime.lastError) {
        renderSite(true, '撤销失败：' + chrome.runtime.lastError.message);
        return;
      }
      renderSite(removed ? false : true, removed ? '已撤销；已打开的页面需刷新才会停止注入' : '撤销未生效');
    });
  });

  bindStartEl.addEventListener('click', () => {
    if (currentTabId == null || !currentPrefix) return;
    renderBinding(hasBinding ? { pathPrefix: currentPrefix, input: false } : null, '已开始：请在页面上点选终端输出区域（Esc 取消）');
    try {
      chrome.runtime.sendMessage({ type: 'startBinding', tabId: currentTabId }, (r: any) => {
        if (chrome.runtime.lastError || !r) return;
        if (r.ok) {
          const rows = r.binding?.rows ? `，${r.binding.rows} 行` : '';
          renderBinding({ pathPrefix: r.binding?.pathPrefix, input: !!r.binding?.input }, `绑定成功${rows}${r.binding?.input ? '，输入框已绑定' : '，仅读屏'}`);
        } else {
          renderBinding(null, '绑定失败：' + (r.error || '未知错误'));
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
    refreshSite();
    try {
      chrome.runtime.sendMessage({ type: 'popup' }, (d: PopupData) => {
        if (chrome.runtime.lastError || !d) return;
        renderState(d);
      });
    } catch {}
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
