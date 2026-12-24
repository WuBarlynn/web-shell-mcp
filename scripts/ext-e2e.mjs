// Full-stack E2E: real headless Chrome + unpacked extension + real MCP server +
// real xterm.js page (shell simulated in page). Pairing is done over CDP by
// writing port+token into chrome.storage.local from the options page.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ssh2 from 'ssh2';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const extDir = path.join(root, 'packages/extension');
const serverEntry = path.join(root, 'packages/mcp-server/dist/index.js');

// The shipped extension injects into every http/https page. The E2E copy narrows
// both host permissions and content-script matches to the local test origin so
// headless runs stay least-privilege; tests/unit/manifest.test.mjs guards the
// shipped static-injection posture.
const testExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-extcopy-'));
fs.cpSync(extDir, testExtDir, { recursive: true });
{
  const mf = JSON.parse(fs.readFileSync(path.join(testExtDir, 'manifest.json'), 'utf8'));
  mf.host_permissions = ['http://127.0.0.1/*'];
  for (const cs of mf.content_scripts || []) cs.matches = ['http://127.0.0.1/*'];
  fs.writeFileSync(path.join(testExtDir, 'manifest.json'), JSON.stringify(mf, null, 2) + '\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function assert(cond, msg, detail) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 600) : ''));
  console.log('ok -', msg);
}
async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error('timeout waiting for ' + label);
}

// Chrome derives an unpacked extension's id from the sha256 of its absolute path.
function unpackedExtensionId(dir) {
  const hash = crypto.createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

// ---- test page: xterm + local mini shell + Vue-style instance reference ----
const html = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>Bastion E2E Terminal</title>
<link rel="stylesheet" href="/xterm.css">
<script src="/xterm.js"></script></head><body>
<div id="host" style="width:700px;height:400px"></div>
<script>
const term = new Terminal({ cols: 80, rows: 24 });
term.open(document.getElementById('host'));
// Simulate a SPA (Vue 2 style) holding the instance only in component state.
document.getElementById('host').__vue__ = { $refs: { vt: term } };
const prompt = () => term.write('\x1b[32m[root@bastion ~]# \x1b[0m');
let cur = '';
let hanging = false;
function runCmd(cmd) {
  if (cmd === 'hang') return null;
  let exit = 0; const lines = [];
  for (const line of cmd.split('\n')) {
    if (line.startsWith('echo ')) lines.push(line.slice(5));
    else if (line === 'fail') { lines.push('boom'); exit = 1; }
    else if (/^\(exit \d+\)$/.test(line)) exit = Number(line.slice(6, -1));
    else if (line.trim()) lines.push('ran: ' + line);
  }
  return { out: lines.join('\r\n'), exit };
}
// Same shape as packages/mcp-server src/command/profiles/posix.ts.
function parseWrapper(cmd) {
  const m = /__wsm_[0-9a-f]{8}_p=WSM:([0-9a-f]{32}):; __wsm_[0-9a-f]{8}_c=\$\(printf %s '([A-Za-z0-9+/=]*)' \| base64 -d\)/.exec(cmd);
  if (!m) return { id: null, real: cmd, decoded: true };
  try {
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return { id: m[1], real: new TextDecoder().decode(bytes), decoded: true };
  } catch {
    return { id: m[1], real: '', decoded: false };
  }
}
function exec(cmd) {
  const w = parseWrapper(cmd);
  if (!w.decoded) { term.write('WSM:' + w.id + ':ERR:DECODE!\r\n'); prompt(); return; }
  const r = runCmd(w.real);
  if (w.id) term.write('WSM:' + w.id + ':B!\r\n');
  if (r === null) { hanging = true; return; }
  if (r.out) term.write(r.out + '\r\n');
  if (w.id) term.write('WSM:' + w.id + ':E:' + r.exit + '!\r\n');
  prompt();
}
term.onData((d) => {
  if (hanging && d === '\x03') { hanging = false; term.write('^C\r\n'); cur = ''; prompt(); return; }
  for (const ch of d) {
    if (ch === '\r') { term.write('\r\n'); const cmd = cur; cur = ''; exec(cmd); }
    else if (ch === '\x03') { term.write('^C\r\n'); cur = ''; prompt(); }
    else if (ch === '\x7f') { if (cur.length) { cur = cur.slice(0, -1); term.write('\b \b'); } }
    else { cur += ch; term.write(ch); }
  }
});
prompt();
</script></body></html>`;

// xcloud-style canvas terminal replica: per-char fillText on a canvas, hidden
// textarea + keyCode/which key handlers. Used to verify the canvas path end to end.
const canvasHtml = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>Bastion E2E Canvas Terminal</title></head><body>
<div id="host" style="width:800px;height:432px"></div>
<script>
const COLS = 80, ROWS = 24, CW = 10, CH = 18;
const host = document.getElementById('host');
const canvas = document.createElement('canvas');
canvas.width = COLS * CW; canvas.height = ROWS * CH;
const ta = document.createElement('textarea');
ta.style.cssText = 'position:absolute;left:-9999px;top:0';
host.appendChild(canvas); host.appendChild(ta);
const ctx = canvas.getContext('2d');
const PROMPT = '[root@bastion ~]# ';
let lines = ['Welcome to the bastion canvas terminal', 'Last login: Tue Dec 22 10:00:00 2026 from 10.0.0.1'];
let cur = '';
let hanging = false;
const isWide = (ch) => { const c = ch.codePointAt(0); return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6); };
function dcol(str) { let n = 0; for (const ch of str) n += isWide(ch) ? 2 : 1; return n; }
function visualRows() {
  const all = lines.concat([PROMPT + cur]);
  const rows = [];
  for (const l of all) {
    if (l === '') { rows.push(''); continue; }
    let row = '', w = 0;
    for (const ch of l) {
      const cw = isWide(ch) ? 2 : 1;
      if (w + cw > COLS) { rows.push(row); row = ''; w = 0; }
      row += ch; w += cw;
    }
    rows.push(row);
  }
  return rows.slice(-ROWS);
}
function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = '15px monospace';
  ctx.textBaseline = 'top';
  const rows = visualRows();
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    const y = r * CH;
    if (!row) continue;
    ctx.fillStyle = 'rgb(0, 0, 0)';
    ctx.fillRect(0, y - 1, Math.max(CW, dcol(row) * CW), CH);
    const isPromptRow = row.startsWith(PROMPT);
    let dc = 0;
    for (const ch of row) {
      if (ch !== ' ') {
        ctx.fillStyle = isPromptRow ? 'rgb(80, 250, 123)' : 'rgb(248, 248, 242)';
        ctx.fillText(ch, dc * CW, y + 2);
      }
      dc += isWide(ch) ? 2 : 1;
    }
  }
  const lastRow = rows.length - 1;
  const lastText = rows[lastRow] || '';
  const lastCh = cur ? cur[cur.length - 1] : ' ';
  const wLast = cur && isWide(lastCh) ? 2 : 1;
  const col = cur ? Math.max(0, dcol(lastText) - wLast) : dcol(lastText);
  if (col >= 0) {
    const cx = col * CW, cy = lastRow * CH;
    ctx.fillStyle = 'rgb(248, 248, 242)';
    ctx.fillRect(cx, cy - 1, wLast * CW, CH);
    if (lastCh !== ' ') { ctx.fillStyle = 'rgb(0, 0, 0)'; ctx.fillText(lastCh, cx, cy + 2); }
  }
}
function runCmd(cmd) {
  if (cmd === 'hang') return null;
  let exit = 0; const o = [];
  for (const line of cmd.split('\n')) {
    if (line.startsWith('echo ')) o.push(line.slice(5));
    else if (line === 'fail') { o.push('boom'); exit = 1; }
    else if (/^\(exit \d+\)$/.test(line)) exit = Number(line.slice(6, -1));
    else if (line.trim()) o.push('ran: ' + line);
  }
  return { o, exit };
}
// Same shape as packages/mcp-server src/command/profiles/posix.ts.
function parseWrapper(cmd) {
  const m = /__wsm_[0-9a-f]{8}_p=WSM:([0-9a-f]{32}):; __wsm_[0-9a-f]{8}_c=\$\(printf %s '([A-Za-z0-9+/=]*)' \| base64 -d\)/.exec(cmd);
  if (!m) return { id: null, real: cmd, decoded: true };
  try {
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return { id: m[1], real: new TextDecoder().decode(bytes), decoded: true };
  } catch {
    return { id: m[1], real: '', decoded: false };
  }
}
function exec(cmd) {
  const w = parseWrapper(cmd);
  if (!w.decoded) { lines.push('WSM:' + w.id + ':ERR:DECODE!'); draw(); return; }
  const r = runCmd(w.real);
  if (w.id) lines.push('WSM:' + w.id + ':B!');
  if (r === null) { hanging = true; return; }
  for (const l of r.o) lines.push(l);
  if (w.id) lines.push('WSM:' + w.id + ':E:' + r.exit + '!');
  draw();
}
ta.addEventListener('keydown', (e) => {
  const k = e.which || e.keyCode;
  if (e.ctrlKey && k === 67) { e.preventDefault(); cur = ''; hanging = false; lines.push('^C'); draw(); return; }
  if (k === 13) { e.preventDefault(); const cmd = cur; cur = ''; lines.push(PROMPT + cmd); exec(cmd); return; }
  if (k === 8) { e.preventDefault(); if (cur) { cur = cur.slice(0, -1); draw(); } return; }
  if (k === 9) { e.preventDefault(); cur += '\t'; draw(); return; }
});
ta.addEventListener('keypress', (e) => {
  if (e.ctrlKey) return;
  const ch = String.fromCharCode(e.which || e.charCode || e.keyCode);
  if (ch >= ' ') { cur += ch; draw(); }
});
draw();
</script></body></html>`;

const gridHtml = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>Bastion E2E Grid Terminal</title></head><body>
<div id="grid-panel" class="grid-terminal"><div class="rows"></div></div>
<div id="decoy-panel">DECOY text must not be read</div>
<textarea id="grid-sink" class="cursor-input" autocomplete="off" style="position:absolute;left:-9999px;top:0"></textarea>
<script>
const rowsEl = document.querySelector('#grid-panel .rows');
const sink = document.getElementById('grid-sink');
const PROMPT = '[root@grid ~]# ';
let lines = ['Welcome to the manually bound grid terminal', 'Last login: Wed Dec 23 10:00:00 2026'];
let cur = '';
let hanging = false;
function render() {
  rowsEl.textContent = '';
  const shown = lines.concat([PROMPT + cur]);
  for (const l of shown) {
    const d = document.createElement('div');
    d.className = 'line';
    d.textContent = l;
    rowsEl.appendChild(d);
  }
}
function runCmd(cmd) {
  if (cmd === 'hang') return null;
  let exit = 0; const o = [];
  for (const line of cmd.split('\n')) {
    if (line.startsWith('echo ')) o.push(line.slice(5));
    else if (line === 'fail') { o.push('boom'); exit = 1; }
    else if (/^\(exit \d+\)$/.test(line)) exit = Number(line.slice(6, -1));
    else if (line.trim()) o.push('ran: ' + line);
  }
  return { o, exit };
}
function parseWrapper(cmd) {
  const m = /__wsm_[0-9a-f]{8}_p=WSM:([0-9a-f]{32}):; __wsm_[0-9a-f]{8}_c=\$\(printf %s '([A-Za-z0-9+/=]*)' \| base64 -d\)/.exec(cmd);
  if (!m) return { id: null, real: cmd, decoded: true };
  try {
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return { id: m[1], real: new TextDecoder().decode(bytes), decoded: true };
  } catch {
    return { id: m[1], real: '', decoded: false };
  }
}
function exec(cmd) {
  const w = parseWrapper(cmd);
  if (!w.decoded) { lines.push('WSM:' + w.id + ':ERR:DECODE!'); render(); return; }
  const r = runCmd(w.real);
  if (w.id) lines.push('WSM:' + w.id + ':B!');
  if (r === null) { hanging = true; return; }
  for (const l of r.o) lines.push(l);
  if (w.id) lines.push('WSM:' + w.id + ':E:' + r.exit + '!');
  render();
}
sink.addEventListener('keydown', (e) => {
  const k = e.which || e.keyCode;
  if (e.ctrlKey && k === 67) { e.preventDefault(); cur = ''; hanging = false; lines.push('^C'); render(); return; }
  if (k === 13) { e.preventDefault(); const cmd = cur; cur = ''; lines.push(PROMPT + cmd); exec(cmd); return; }
  if (k === 8) { e.preventDefault(); if (cur) { cur = cur.slice(0, -1); render(); } return; }
});
sink.addEventListener('keypress', (e) => {
  if (e.ctrlKey) return;
  const ch = String.fromCharCode(e.which || e.charCode || e.keyCode);
  if (ch >= ' ') { cur += ch; render(); }
});
render();
</script></body></html>`;

const files = {
  '/xterm.js': path.join(root, 'node_modules/@xterm/xterm/lib/xterm.js'),
  '/xterm.css': path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'),
};
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } else if (url === '/canvas') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(canvasHtml);
  } else if (url === '/grid') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(gridHtml);
  } else if (url === '/grid2') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(gridHtml);
  } else if (url === '/stale') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(canvasHtml);
  } else if (files[url]) {
    res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'application/javascript' });
    res.end(fs.readFileSync(files[url]));
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const webPort = server.address().port;
const pageUrl = `http://127.0.0.1:${webPort}/`;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-exthome-'));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-extprofile-'));
// Seed a random-port config so tests never collide with a real server instance
// the user's MCP client may be running on the default port.
const testPort = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const testToken = crypto.randomBytes(24).toString('hex');
const testRelayPort = await new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
fs.mkdirSync(path.join(tmpHome, '.web-shell-mcp'), { recursive: true });
fs.writeFileSync(
  path.join(tmpHome, '.web-shell-mcp/config.json'),
  JSON.stringify({ port: testPort, token: testToken, relayPort: testRelayPort })
);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
  env: { ...process.env, HOME: tmpHome },
  stderr: 'pipe',
});
const client = new Client({ name: 'ext-e2e', version: '0.0.0' });
await client.connect(transport);
transport.stderr?.on('data', (d) => process.stderr.write('[mcp-server] ' + d));
let chromeProc;
let cdp;
process.on('exit', () => {
  try {
    chromeProc?.kill('SIGKILL');
  } catch {}
});
const crash = (e) => {
  console.error(String((e && e.stack) || e));
  try {
    chromeProc?.kill('SIGKILL');
  } catch {}
  process.exit(1);
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);

try {
  const cfg = await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(tmpHome, '.web-shell-mcp/config.json'), 'utf8'));
    } catch {
      return null;
    }
  }, 5000, 'server config');
  assert(typeof cfg.port === 'number' && cfg.token.length >= 32, 'MCP server config generated');

  chromeProc = spawn(
    chrome,
    [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profile}`,
      '--enable-unsafe-extension-debugging',
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let chromeErr = '';
  chromeProc.stderr.on('data', (d) => (chromeErr += d));

  let devtoolsPort;
  try {
    devtoolsPort = await waitFor(() => {
      try {
        const t = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
        return { port: Number(t[0]), path: t[1].trim() };
      } catch {
        return null;
      }
    }, 25000, 'DevToolsActivePort');
  } catch (e) {
    throw new Error(String(e) + '\nchrome stderr:\n' + chromeErr.slice(-1500));
  }

  cdp = new WebSocket(`ws://127.0.0.1:${devtoolsPort.port}${devtoolsPort.path}`);
  await new Promise((res, rej) => {
    cdp.once('open', res);
    cdp.once('error', rej);
  });
  let cdpSeq = 0;
  const cdpPending = new Map();
  cdp.on('message', (raw) => {
    const m = JSON.parse(String(raw));
    if (m.id && cdpPending.has(m.id)) {
      const p = cdpPending.get(m.id);
      cdpPending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
  const cdpSend = (method, params, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++cdpSeq;
      cdpPending.set(id, { resolve, reject });
      cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });

  const extId = (await cdpSend('Extensions.loadUnpacked', { path: fs.realpathSync(testExtDir) })).id;
  assert(typeof extId === 'string' && extId.length === 32, 'extension loaded via CDP Extensions.loadUnpacked (' + String(extId).slice(0, 8) + '…)');
  const opt = await cdpSend('Target.createTarget', { url: `chrome-extension://${extId}/options.html` });
  const att = await cdpSend('Target.attachToTarget', { targetId: opt.targetId, flatten: true });
  const evalOpt = async (expression, userGesture = false) => {
    const r = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture }, att.sessionId);
    if (r.exceptionDetails) throw new Error('options eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result && r.result.value;
  };
  await waitFor(async () => {
    try {
      return await evalOpt('document.readyState === "complete" && !!document.body && typeof chrome !== "undefined" && !!chrome.storage && !!chrome.storage.local ? "ready" : null');
    } catch {
      return null;
    }
  }, 8000, 'options page ready');
  const setRes = await evalOpt(`chrome.storage.local.set({ port: ${cfg.port}, token: ${JSON.stringify(cfg.token)} }).then(() => 'stored')`);
  assert(setRes === 'stored', 'extension storage paired via options page (extension id ' + extId.slice(0, 8) + '…)');

  const gridUrl = pageUrl + 'grid';
  const bindingRes = await evalOpt(
    `chrome.storage.local.set({ bindings: [{ version: 1, origin: ${JSON.stringify(new URL(gridUrl).origin)}, pathPrefix: ${JSON.stringify(gridUrl)}, read: { selector: 'div#grid-panel' }, input: { selector: 'textarea#grid-sink' }, createdAt: Date.now() }] }).then(() => 'stored')`
  );
  assert(bindingRes === 'stored', 'manual binding stored via options page');

  const confirmAndWait = async (urlSuffix, mode) => {
    const data = await evalOpt(`new Promise((res) => chrome.runtime.sendMessage({ type: 'popup' }, (d) => res(d)))`);
    const frame = (data?.frames || []).find(
      (f) => String(f.url || '').endsWith(urlSuffix) && (f.terminals || []).some((t) => t.mode === mode)
    );
    const term = frame && frame.terminals.find((t) => t.mode === mode);
    assert(!!term, 'terminal available for confirmation', { urlSuffix, mode, frames: data?.frames });
    const r = await evalOpt(
      `new Promise((res) => chrome.runtime.sendMessage({ type: 'confirmTerminal', tabId: ${frame.tabId}, frameId: ${frame.frameId}, terminalId: ${JSON.stringify(term.id)} }, (x) => res(x)))`
    );
    assert(r && r.ok === true, 'terminal confirmed via popup message (' + mode + ')', r);
    const metaFor = (text) => {
      const lines = String(text).split('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = /^\s*url:\s*(\S+)/.exec(lines[i]);
        if (!m || !m[1].endsWith(urlSuffix)) continue;
        const meta = lines[i + 1] || '';
        if (!meta.includes('mode=' + mode)) continue;
        return meta;
      }
      return '';
    };
    await waitFor(async () => {
      const rr = await client.callTool({ name: 'list_sessions', arguments: {} });
      if (rr.isError) return null;
      return metaFor(rr.content[0].text).includes('confirmed=true') ? 'ok' : null;
    }, 5000, 'confirmed terminal listed');
  };

  const xtermTarget = await cdpSend('Target.createTarget', { url: pageUrl });

  const listText = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    return r.isError ? null : r.content[0].text;
  }, 15000, 'terminal discovered by MCP server');
  const firstSession = (text) => {
    const m = /^(s_[A-Za-z0-9_-]+)$/m.exec(text);
    return m ? m[1] : null;
  };
  const sm = firstSession(listText);
  assert(!!sm && listText.includes('Bastion E2E Terminal') && listText.includes('mode=instance'), 'list_sessions finds the real Chrome tab terminal (instance mode)', listText);
  const sid = sm;
  await confirmAndWait('/', 'instance');

  const run = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;

  const echoJson = JSON.parse(await run('run_command', { session: sid, command: 'echo hello-e2e' }));
  assert(echoJson.exit_code === 0 && echoJson.output === 'hello-e2e', 'run_command through full stack: echo', echoJson);

  const multiJson = JSON.parse(await run('run_command', { session: sid, command: 'echo a\necho b' }));
  assert(multiJson.exit_code === 0 && multiJson.output === 'a\nb', 'run_command multi-line', multiJson);

  const utfJson = JSON.parse(await run('run_command', { session: sid, command: 'echo 中文-输出' }));
  assert(utfJson.exit_code === 0 && utfJson.output === '中文-输出', 'run_command UTF-8 output', utfJson);

  const failJson = JSON.parse(await run('run_command', { session: sid, command: 'fail' }));
  assert(failJson.exit_code === 1 && failJson.output === 'boom', 'run_command non-zero exit code', failJson);

  const codeJson = JSON.parse(await run('run_command', { session: sid, command: '(exit 123)' }));
  assert(codeJson.exit_code === 123 && codeJson.output === '', 'run_command reports 3-digit exit code 123', codeJson);

  const hangRes = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'hang', timeout_ms: 900, on_timeout: 'interrupt' } });
  const hangJson = JSON.parse(hangRes.content[0].text);
  assert(
    hangRes.isError === true && hangJson.timed_out === true && hangJson.interrupted === true && hangJson.delivery === 'dispatched',
    'run_command timeout + Ctrl+C on request',
    hangJson
  );

  await run('read_screen', { session: sid }); // clear RUN_UNCERTAIN after the timeout
  const afterJson = JSON.parse(await run('run_command', { session: sid, command: 'echo recovered' }));
  assert(afterJson.exit_code === 0 && afterJson.output === 'recovered', 'session usable after interrupt', afterJson);

  const sendText = await run('send_input', { session: sid, text: 'echo typed-e2e', keys: ['enter'] });
  assert(/Sent 15 char/.test(sendText), 'send_input types through extension', sendText);
  const waitJson = JSON.parse(await run('wait_for', { session: sid, pattern: '^typed-e2e$', timeout_ms: 3000 }));
  assert(waitJson.matched === true && waitJson.line === 'typed-e2e', 'wait_for sees typed output', waitJson);

  const actSend = await run('send_input', {
    session: sid,
    actions: [
      { type: 'text', text: 'echo actions-e2e' },
      { type: 'key', key: 'enter' },
    ],
  });
  assert(/Sent 2 action/.test(actSend), 'send_input actions reach the instance channel', actSend);
  const actWait = JSON.parse(await run('wait_for', { session: sid, pattern: '^actions-e2e$', timeout_ms: 3000 }));
  assert(actWait.matched === true, 'wait_for sees action-typed output', actWait);

  const screenText = await run('read_screen', { session: sid });
  assert(screenText.includes('alt_screen=false') && screenText.includes('[root@bastion ~]#'), 'read_screen returns real terminal screen', screenText);

  // ---------- canvas terminal tab (xcloud-style) ----------
  await cdpSend('Target.createTarget', { url: pageUrl + 'canvas' });
  const findSessionByUrl = (text, urlSuffix, mode) => {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*url:\s*(\S+)/.exec(lines[i]);
      if (m && m[1].endsWith(urlSuffix) && (!mode || (lines[i + 1] || '').includes('mode=' + mode))) {
        for (let j = i - 1; j >= 0; j--) {
          const sm = /^(s_[A-Za-z0-9_-]+)\s*$/.exec(lines[j]);
          if (sm) return sm[1];
        }
      }
    }
    return null;
  };
  const csid = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError) return null;
    return findSessionByUrl(r.content[0].text, '/canvas', 'canvas');
  }, 15000, 'canvas terminal discovered by MCP server');
  assert(/^s_[A-Za-z0-9_-]+$/.test(csid), 'list_sessions finds canvas terminal (mode=canvas)', csid);
  await confirmAndWait('/canvas', 'canvas');

  const cEcho = JSON.parse(await run('run_command', { session: csid, command: 'echo canvas-full' }));
  assert(cEcho.exit_code === 0 && cEcho.output === 'canvas-full', 'canvas: run_command echo (wrapped sentinel line)', cEcho);

  const cMulti = JSON.parse(await run('run_command', { session: csid, command: 'echo a\necho b' }));
  assert(cMulti.exit_code === 0 && cMulti.output === 'a\nb', 'canvas: run_command multi-line', cMulti);

  const cUtf = JSON.parse(await run('run_command', { session: csid, command: 'echo 中文-全栈' }));
  assert(cUtf.exit_code === 0 && cUtf.output === '中文-全栈', 'canvas: run_command UTF-8 output', cUtf);

  const cFail = JSON.parse(await run('run_command', { session: csid, command: 'fail' }));
  assert(cFail.exit_code === 1 && cFail.output === 'boom', 'canvas: run_command non-zero exit code', cFail);

  const cCode = JSON.parse(await run('run_command', { session: csid, command: '(exit 123)' }));
  assert(cCode.exit_code === 123 && cCode.output === '', 'canvas: run_command 3-digit exit code', cCode);

  const cHang = await client.callTool({ name: 'run_command', arguments: { session: csid, command: 'hang', timeout_ms: 900, on_timeout: 'interrupt' } });
  const cHangJson = JSON.parse(cHang.content[0].text);
  assert(cHang.isError === true && cHangJson.timed_out === true && cHangJson.interrupted === true, 'canvas: timeout sends Ctrl+C on request', cHangJson);

  await run('read_screen', { session: csid }); // clear RUN_UNCERTAIN after the timeout
  const cAfter = JSON.parse(await run('run_command', { session: csid, command: 'echo recovered' }));
  assert(cAfter.exit_code === 0 && cAfter.output === 'recovered', 'canvas: usable after interrupt', cAfter);

  const cSend = await run('send_input', { session: csid, text: 'echo typed-canvas', keys: ['enter'] });
  assert(/Sent 18 char/.test(cSend), 'canvas: send_input types through synthetic keys', cSend);
  const cWait = JSON.parse(await run('wait_for', { session: csid, pattern: '^typed-canvas$', timeout_ms: 3000 }));
  assert(cWait.matched === true && cWait.line === 'typed-canvas', 'canvas: wait_for sees typed output', cWait);

  const cScreen = await run('read_screen', { session: csid });
  assert(
    cScreen.includes('mode=canvas') && cScreen.includes('screen=unknown') && cScreen.includes('alt_screen=false') && cScreen.includes('[root@bastion ~]#'),
    'canvas: read_screen reports unknown screen state honestly',
    cScreen
  );

  // ---------- manually bound DOM-grid terminal tab ----------
  const gridTarget = await cdpSend('Target.createTarget', { url: gridUrl });
  const gsid = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError) return null;
    return findSessionByUrl(r.content[0].text, '/grid', 'dom-grid');
  }, 15000, 'bound grid terminal discovered by MCP server');
  assert(/^s_[A-Za-z0-9_-]+$/.test(gsid), 'list_sessions finds manually bound dom-grid terminal', gsid);
  await confirmAndWait('/grid', 'dom-grid');

  const gScreen = await run('read_screen', { session: gsid });
  assert(
    gScreen.includes('mode=dom-grid') && gScreen.includes('screen=unknown') && gScreen.includes('[root@grid ~]#') && !gScreen.includes('DECOY'),
    'dom-grid read_screen returns only the bound rows',
    gScreen
  );

  const gEcho = JSON.parse(await run('run_command', { session: gsid, command: 'echo grid-full' }));
  assert(gEcho.exit_code === 0 && gEcho.output === 'grid-full', 'dom-grid run_command through bound input', gEcho);

  await run('send_input', { session: gsid, text: 'typed-grid', keys: ['enter'] });
  const gWait = JSON.parse(await run('wait_for', { session: gsid, pattern: 'typed-grid', timeout_ms: 3000 }));
  assert(gWait.matched === true && /typed-grid/.test(gWait.line || ''), 'dom-grid wait_for sees typed output', gWait);

  // ---------- guided pick flow: popup -> background -> page -> storage ----------
  const grid2Url = pageUrl + 'grid2';
  const g2Target = await cdpSend('Target.createTarget', { url: grid2Url });
  await waitFor(async () => {
    const r = await evalOpt(`new Promise((res) => chrome.runtime.sendMessage({ type: 'popup' }, (d) => res(d)))`);
    return r && Array.isArray(r.frames) && r.frames.some((f) => String(f.url || '').endsWith('/grid2')) ? 'ready' : null;
  }, 10000, 'grid2 frame registered');
  const g2TabId = await evalOpt(
    `new Promise((res) => chrome.tabs.query({}, (tabs) => { const t = tabs.find((x) => String(x.url || '').endsWith('/grid2')); res(t ? t.id : null); }))`
  );
  assert(Number.isInteger(g2TabId), 'grid2 tab id resolved', g2TabId);
  const attG2 = await cdpSend('Target.attachToTarget', { targetId: g2Target.targetId, flatten: true });
  const evalG2 = async (expression) => {
    const r = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, attG2.sessionId);
    if (r.exceptionDetails) throw new Error('grid2 eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result && r.result.value;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Start the pick from the extension page; the call resolves after both clicks.
  const bindFlow = evalOpt(`new Promise((res) => chrome.runtime.sendMessage({ type: 'startBinding', tabId: ${g2TabId} }, (r) => res(r)))`);
  await sleep(400);
  await evalG2(`document.querySelector('#grid-panel .line').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), 'clicked'`);
  for (let i = 0; i < 6; i++) {
    await sleep(250);
    await evalG2(`document.getElementById('grid-sink').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), 'clicked'`);
  }
  const bindResult = await bindFlow;
  assert(bindResult && bindResult.ok === true && bindResult.binding && bindResult.binding.input === true, 'guided pick saves read+input binding', bindResult);

  const g2sid = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError) return null;
    return findSessionByUrl(r.content[0].text, '/grid2', 'dom-grid');
  }, 15000, 'picked terminal discovered by MCP server');
  assert(/^s_[A-Za-z0-9_-]+$/.test(g2sid), 'picked binding creates a dom-grid session', g2sid);
  const g2Screen = await run('read_screen', { session: g2sid });
  assert(g2Screen.includes('[root@grid ~]#') && g2Screen.includes('mode=dom-grid'), 'picked binding reads the terminal rows', g2Screen);

  const clearRes = await evalOpt(
    `new Promise((res) => chrome.runtime.sendMessage({ type: 'clearBinding', pathPrefix: ${JSON.stringify(grid2Url)} }, (r) => res(r)))`
  );
  assert(clearRes && clearRes.ok === true, 'binding cleared via popup message', clearRes);
  await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError) return 'gone';
    return findSessionByUrl(r.content[0].text, '/grid2', 'dom-grid') ? null : 'gone';
  }, 8000, 'cleared binding stops listing the terminal');

  // ---------- Esc cancels an active pick and removes the overlay ----------
  // Regression: the cleanup path used to set `done` before removing the shadow
  // host, so Escape rejected the pick but left the overlay and listeners up.
  const cancelFlow = evalOpt(`new Promise((res) => chrome.runtime.sendMessage({ type: 'startBinding', tabId: ${g2TabId} }, (r) => res(r)))`);
  await sleep(500);
  assert((await evalG2(`!!document.getElementById('__wsm_pick_host')`)) === true, 'pick overlay is shown on the page');
  await evalG2(`document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), 'body'`);
  await sleep(200);
  const afterBody = await evalOpt(`new Promise((res) => chrome.runtime.sendMessage({ type: 'bindingStatus', url: ${JSON.stringify(grid2Url)} }, (r) => res(r)))`);
  assert(afterBody && afterBody.binding === null, 'clicking the page background does not save a body-wide binding', afterBody);
  assert((await evalG2(`!!document.getElementById('__wsm_pick_host')`)) === true, 'overlay stays up after a rejected background click');
  await evalG2(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })), 'esc'`);
  const cancelResult = await cancelFlow;
  assert(cancelResult && cancelResult.ok === false && /已取消点选/.test(cancelResult.error || ''), 'Escape cancels the pick', cancelResult);
  assert((await evalG2(`document.getElementById('__wsm_pick_host') === null`)) === true, 'Escape removes the pick overlay');

  // ---------- loopback SSH relay: real SSH client mirrors a real web terminal ----------
  const relaySid = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError) return null;
    return findSessionByUrl(r.content[0].text, '/', 'instance');
  }, 8000, 'xterm session for the relay');
  const sshConn = await new Promise((resolve, reject) => {
    const c = new ssh2.Client();
    c.on('ready', () => resolve(c));
    c.on('error', reject);
    c.connect({ host: '127.0.0.1', port: cfg.relayPort, username: relaySid, password: cfg.token, readyTimeout: 8000 });
  });
  const relayStream = await new Promise((resolve, reject) => {
    sshConn.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (e, s) => (e ? reject(e) : resolve(s)));
  });
  let relayOut = '';
  relayStream.on('data', (d) => {
    relayOut += d.toString();
  });
  relayStream.stderr?.on('data', (d) => {
    relayOut += d.toString();
  });
  await waitFor(() => (relayOut.includes('root@bastion') ? 'ok' : null), 10000, 'relay mirrors the web screen');
  assert(/\x1b\[\?1049h/.test(relayOut), 'relay enters the alternate screen');
  relayStream.write('echo relay-e2e\r');
  await waitFor(async () => {
    const r = await run('read_screen', { session: relaySid });
    return r.includes('relay-e2e') ? 'ok' : null;
  }, 8000, 'relay keystrokes reach the web terminal');
  sshConn.end();

  // ---------- R01: navigation retires the previous document handle ----------
  const staleTarget = await cdpSend('Target.createTarget', { url: pageUrl + 'stale' });
  const staleSid = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError) return null;
    return findSessionByUrl(r.content[0].text, '/stale', 'canvas');
  }, 15000, 'pre-reload session discovered');
  assert(/^s_[A-Za-z0-9_-]+$/.test(staleSid), 'pre-reload session handle issued', staleSid);
  const staleAtt = await cdpSend('Target.attachToTarget', { targetId: staleTarget.targetId, flatten: true });
  await cdpSend('Page.reload', {}, staleAtt.sessionId);
  const staleRead = await client.callTool({ name: 'read_screen', arguments: { session: staleSid } });
  assert(
    staleRead.isError === true && /STALE_SESSION|terminal frame is gone|not registered its document/.test(staleRead.content[0].text),
    'R01 old handle is rejected after navigation',
    staleRead.content[0].text
  );
  const newSid = await waitFor(async () => {
    const r = await client.callTool({ name: 'list_sessions', arguments: {} });
    if (r.isError || !r.content[0].text.includes('/stale')) return null;
    const sid = findSessionByUrl(r.content[0].text, '/stale', 'canvas');
    return sid && sid !== staleSid ? sid : null;
  }, 15000, 'post-reload session discovered');
  assert(/^s_[A-Za-z0-9_-]+$/.test(newSid) && newSid !== staleSid, 'R01 reload issues a new handle', { staleSid, newSid });

  // ---------- extension popup (toolbar action) ----------
  const att2 = await cdpSend('Target.attachToTarget', { targetId: xtermTarget.targetId, flatten: true });
  const evalPage = async (expression) => {
    const r = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, att2.sessionId);
    if (r.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result && r.result.value;
  };
  const overlay = await evalPage(`!!document.getElementById('wsm-panel-host')`);
  assert(overlay === false, 'no overlay injected into web pages', overlay);

  const popupTarget = await cdpSend('Target.createTarget', { url: `chrome-extension://${extId}/popup.html` });
  const attP = await cdpSend('Target.attachToTarget', { targetId: popupTarget.targetId, flatten: true });
  const evalPopup = async (expression) => {
    const r = await cdpSend('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, attP.sessionId);
    if (r.exceptionDetails) throw new Error('popup eval failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 300));
    return r.result && r.result.value;
  };
  await waitFor(
    async () => {
      try {
        return await evalPopup(`document.readyState === 'complete' && !!document.getElementById('term-list') ? 'ready' : null`);
      } catch {
        return null;
      }
    },
    8000,
    'popup page ready'
  );
  const popupText = await waitFor(async () => {
    const t = await evalPopup(`document.body.innerText`);
    return t && t.includes('instance') && t.includes('canvas') && /已连接 127\.0\.0\.1:/.test(t) ? t : null;
  }, 8000, 'popup populated with both sessions');
  assert(/Web Shell MCP/.test(popupText), 'popup title present', popupText.slice(0, 80));
  assert(/已连接 127\.0\.0\.1:/.test(popupText), 'popup shows bridge connection status', popupText.slice(0, 200));
  assert(/instance/.test(popupText) && /80×24/.test(popupText) && /Bastion E2E Terminal/.test(popupText), 'popup lists xterm terminal (mode/dims/title)', popupText.slice(0, 700));
  assert(/canvas/.test(popupText) && /Bastion E2E Canvas Terminal/.test(popupText), 'popup lists canvas terminal', popupText.slice(0, 700));
  const popupGrid = await waitFor(async () => {
    const t = await evalPopup(`document.body.innerText`);
    return t && t.includes('dom-grid') ? t : null;
  }, 8000, 'popup shows the bound dom-grid terminal');
  assert(/Bastion E2E Grid Terminal/.test(popupGrid), 'popup lists manually bound terminal', popupGrid.slice(0, 700));
  assert(/当前页面/.test(popupText) && /探测到的终端/.test(popupText) && /设置/.test(popupText), 'popup shows page info, terminals section and settings', popupText.slice(0, 300));
  assert(/自动注入/.test(popupText) && !/授权本站点/.test(popupText) && !/未授权/.test(popupText), 'popup has no site authorization flow', popupText.slice(0, 400));
  assert(/手动绑定/.test(popupText) && /点选终端区域/.test(popupText), 'popup shows the manual binding section', popupText.slice(0, 400));
  assert(
    /本地 SSH 中转/.test(popupText) && popupText.includes(`ssh -p ${cfg.relayPort} relay@127.0.0.1`),
    'popup shows the SSH relay section and command',
    popupText.slice(0, 700)
  );
  const relayState = await waitFor(async () => {
    const t = await evalPopup(`document.getElementById('relay-state').textContent`);
    return t && /已监听 127\.0\.0\.1:\d+/.test(t) ? t : null;
  }, 8000, 'relay listening state in the popup');
  assert(relayState.includes(`:${cfg.relayPort}`), 'popup reports the relay port from the server', relayState);
  assert(/诊断/.test(popupText) && /扩展 v\d+\.\d+\.\d+/.test(popupText), 'popup shows sanitized diagnostics', popupText.slice(-400));
  const prefill = await evalPopup(
    `(() => { const p = document.getElementById('port'); const t = document.getElementById('token'); return { port: p && p.value, tokenLen: t && t.value ? t.value.length : 0 }; })()`
  );
  assert(prefill.port === String(cfg.port) && prefill.tokenLen === cfg.token.length, 'popup settings prefilled from storage', prefill);
  await evalPopup(`(() => { document.getElementById('port').value = '${cfg.port}'; document.getElementById('save').click(); return 'clicked'; })()`);
  const savedMsg = await waitFor(async () => {
    const m = await evalPopup(`document.getElementById('msg').textContent`);
    return m === '已保存' ? m : null;
  }, 4000, 'save confirmation');
  assert(savedMsg === '已保存', 'popup save button works', savedMsg);
  const persisted = await evalPopup(`new Promise((res) => chrome.storage.local.get(['port','token'], (r) => res({ port: r.port, token: r.token })))`);
  assert(persisted.port === cfg.port && persisted.token === cfg.token, 'settings stored from popup match config', { port: persisted.port, tokenLen: persisted.token ? persisted.token.length : 0 });
  const buttons = await evalPopup(`!!document.getElementById('refresh') && !!document.getElementById('options')`);
  assert(buttons === true, 'popup has refresh and options-page buttons', buttons);

  // ---------- R09: SPA route change invalidates the path-scoped binding ----------
  const gridAtt = await cdpSend('Target.attachToTarget', { targetId: gridTarget.targetId, flatten: true });
  await cdpSend(
    'Runtime.evaluate',
    { expression: "history.pushState({}, '', '/grid-moved')", returnByValue: true },
    gridAtt.sessionId
  );
  await sleep(1400);
  const movedRead = await client.callTool({ name: 'read_screen', arguments: { session: gsid } });
  assert(
    movedRead.isError === true && /STALE_SESSION/.test(movedRead.content[0].text),
    'R09 SPA path change invalidates the bound terminal handle',
    movedRead.content[0].text
  );
  const movedList = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert(
    !/\/grid-moved[\s\S]{0,200}mode=dom-grid/.test(movedList.content[0].text),
    'R09 moved SPA path is not listed with the old binding',
    movedList.content[0].text
  );

  console.log('\nEXT E2E PASS');
} catch (e) {
  console.error(String((e && e.stack) || e));
  process.exitCode = 1;
} finally {
  try {
    cdp?.close();
  } catch {}
  try {
    chromeProc?.kill('SIGKILL');
  } catch {}
  try {
    await client.close();
  } catch {}
  server.close();
  await sleep(300);
  for (const dir of [profile, tmpHome, testExtDir]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {}
  }
}
