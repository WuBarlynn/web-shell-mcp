// Browser test for the MAIN-world page hook against a real xterm.js terminal.
// Serves a test page, runs it in headless Chrome, parses the results from the DOM.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const html = String.raw`<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/xterm.css">
<script src="/xterm.js"></script>
</head><body>
<div id="host" style="width:700px;height:400px"></div>
<pre id="result">PENDING</pre>
<script src="/page-hook.js"></script>
<script>
const out = [];
function log(name, pass, detail) { out.push({ name, pass: !!pass, detail: pass ? undefined : detail }); }
(async () => {
  try {
    const term = new Terminal({ cols: 80, rows: 24 });
    term.open(document.getElementById('host'));
    const prompt = () => term.write('\x1b[32m[root@fake ~]# \x1b[0m');
    let cur = '';
    let hanging = false;
    function runCmd(cmd) {
      if (cmd === 'hang') return null;
      let exit = 0; const lines = [];
      for (const line of cmd.split('\n')) {
        if (line.startsWith('echo ')) lines.push(line.slice(5));
        else if (line === 'fail') { lines.push('boom'); exit = 1; }
        else if (line.trim()) lines.push('ran: ' + line);
      }
      return { out: lines.join('\r\n'), exit };
    }
    function exec(cmd) {
      const m = /^eval "\$\(printf %s '([A-Za-z0-9+/=]+)' \| base64 -d\)"; echo __WSM_([0-9a-f]{6})__\$\?$/.exec(cmd);
      let real = cmd, id = null;
      if (m) {
        const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
        real = new TextDecoder().decode(bytes);
        id = m[2];
      }
      const r = runCmd(real);
      if (r === null) { hanging = true; return; }
      if (r.out) term.write(r.out + '\r\n');
      if (id) term.write('__WSM_' + id + '__' + r.exit + '\r\n');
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

    let seq = 1;
    const pending = new Map();
    window.addEventListener('message', (ev) => {
      if (ev.source !== window) return;
      const d = ev.data;
      if (!d || d.__wsm !== 'res') return;
      const p = pending.get(d.id);
      if (p) { pending.delete(d.id); p(d); }
    });
    function rpc(method, params) {
      return new Promise((resolve) => {
        const id = seq++;
        pending.set(id, resolve);
        window.postMessage({ __wsm: 'req', id, method, params: params || {} }, '*');
      });
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const settle = (t) => new Promise((r) => t.write('', r));

    prompt();
    await settle(term); await sleep(80);

    // Phase A: nothing exposed -> DOM scrape fallback
    let r = await rpc('list');
    const tA = r.result && r.result.terminals && r.result.terminals[0];
    log('A1 list finds terminal in dom mode', r.ok && r.result.terminals.length === 1 && tA && tA.mode === 'dom', r);
    const id = tA && tA.id;
    r = await rpc('snapshot', { id, scrollback: false });
    log('A2 dom snapshot shows prompt (ANSI stripped)', r.ok && /\[root@fake ~\]#/.test(r.result.text), r);
    r = await rpc('input', { id, data: 'echo dom-ok\r' });
    await sleep(250); await settle(term);
    r = await rpc('snapshot', { id, scrollback: false });
    log('A3 dom input executes command (DOM rows re-render)', r.result && r.result.text.split('\n').some((l) => l.trim() === 'dom-ok'), r);

    // Phase B: ttyd-style window.term global -> instance mode
    window.term = term;
    await sleep(5100); // let the 5s negative-cache for the DOM-mode miss expire
    r = await rpc('list');
    const tB = r.result.terminals[0];
    log('B1 instance discovered via window.term', tB.mode === 'instance' && tB.cols === 80 && tB.rows === 24, tB);
    r = await rpc('snapshot', { id, scrollback: true });
    log('B2 instance snapshot readable', r.ok && r.result.mode === 'instance' && /\[root@fake ~\]#/.test(r.result.text), r);
    const ir = await rpc('input', { id, data: 'echo inst-ok\r' });
    await sleep(120); await settle(term);
    r = await rpc('snapshot', { id, scrollback: false });
    log('B3 instance input reaches shell', ir.ok && ir.result.mode !== 'dom' && r.result.text.includes('inst-ok'), { ir, text: r.result && r.result.text });

    // B4: run_command sentinel wrapper (same string the MCP server sends), UTF-8 output
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode('echo 中文-wrapped')));
    const wrapper = 'eval "$(printf %s \'' + b64 + '\' | base64 -d)"; echo __WSM_abc123__$?';
    await rpc('input', { id, data: wrapper + '\r' });
    await sleep(150); await settle(term);
    r = await rpc('snapshot', { id, scrollback: true });
    log('B4 wrapper decodes, utf8 output, exit marker', r.result.text.includes('中文-wrapped') && r.result.text.includes('__WSM_abc123__0'), r.result && r.result.text);

    // B5: long wrapped lines merge into one logical line
    const long = 'X'.repeat(200);
    await rpc('input', { id, data: 'echo ' + long + '\r' });
    await sleep(150); await settle(term);
    r = await rpc('snapshot', { id, scrollback: true });
    log('B5 wrapped rows merge to logical line', r.result.text.split('\n').some((l) => l === long), (r.result.text.match(/X+/g) || []).map((s) => s.length));

    // Phase C: Vue-style expando discovery on a second terminal, no global reference
    const host2 = document.createElement('div');
    host2.id = 'host2';
    host2.style.cssText = 'width:400px;height:200px';
    document.body.appendChild(host2);
    const term2 = new Terminal({ cols: 40, rows: 10 });
    term2.open(host2);
    host2.__vue__ = { $refs: { vt: term2 } };
    term2.write('[root@v2 ~]# ');
    await settle(term2); await sleep(80);
    r = await rpc('list');
    const modes = r.result.terminals.map((t) => t.cols + ':' + t.mode + ':' + t.altScreen);
    log('C1 vue expando instance discovery', r.result.terminals.length === 2 && r.result.terminals.some((t) => t.mode === 'instance' && t.cols === 40), modes);

    // Phase D: alternate screen flag
    term2.write('\x1b[?1049h');
    await settle(term2); await sleep(120);
    r = await rpc('list');
    log('D1 alt_screen reported', r.result.terminals.some((t) => t.cols === 40 && t.altScreen === true), r.result.terminals);

    // Phase E: bad terminal id errors cleanly, unknown method errors cleanly
    r = await rpc('snapshot', { id: 't999', scrollback: false });
    log('E1 unknown terminal errors', r.ok === false && /terminal not found/.test(r.error || ''), r);
    r = await rpc('wat', {});
    log('E2 unknown method errors', r.ok === false && /unknown method/.test(r.error || ''), r);
  } catch (e) {
    out.push({ name: 'EXCEPTION', pass: false, detail: String((e && e.stack) || e) });
  }
  await fetch('/result', { method: 'POST', body: JSON.stringify(out) });
  document.getElementById('result').textContent = JSON.stringify(out);
})();
</script></body></html>`;

const files = {
  '/xterm.js': path.join(root, 'node_modules/@xterm/xterm/lib/xterm.js'),
  '/xterm.css': path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'),
  '/page-hook.js': path.join(root, 'packages/extension/dist/page-hook.js'),
};

let onResult;
const resultPromise = new Promise((r) => (onResult = r));

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  } else if (url === '/result' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.writeHead(200);
      res.end('ok');
      onResult(body);
    });
  } else if (files[url]) {
    res.writeHead(200, { 'content-type': url.endsWith('.css') ? 'text/css' : 'application/javascript' });
    res.end(fs.readFileSync(files[url]));
  } else {
    res.writeHead(404);
    res.end();
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-chrome-'));

const child = spawn(
  chrome,
  [
    '--headless',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
    `--user-data-dir=${profile}`,
    `http://127.0.0.1:${port}/`,
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
let stderr = '';
child.stderr.on('data', (d) => (stderr += d));
const killTimer = setTimeout(() => child.kill('SIGKILL'), 60000);
const raw = await Promise.race([
  resultPromise,
  new Promise((r) => child.on('close', () => r(null))),
  new Promise((r) => setTimeout(() => r(null), 55000)),
]);
clearTimeout(killTimer);
child.kill('SIGKILL');
server.close();
try {
  fs.rmSync(profile, { recursive: true, force: true });
} catch {
  await new Promise((r) => setTimeout(r, 400));
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
}

if (!raw) {
  console.error('No result received from test page.\nstderr tail:', stderr.slice(-1000));
  process.exit(1);
}
const results = JSON.parse(raw);
let failed = 0;
for (const r of results) {
  console.log((r.pass ? 'ok - ' : 'FAIL - ') + r.name + (r.pass ? '' : ' :: ' + JSON.stringify(r.detail).slice(0, 800)));
  if (!r.pass) failed++;
}
console.log(failed ? `\n${failed} FAILED` : '\nXTERM E2E PASS');
process.exit(failed ? 1 : 0);
