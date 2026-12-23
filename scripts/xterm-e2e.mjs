// Browser test for the MAIN-world page hook against a real xterm.js terminal.
// Serves a test page, runs it in headless Chrome, parses the results from the DOM.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPosixCommand } from '../packages/mcp-server/dist/command/profiles/posix.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Build the real one-line wrapper so the page mock is fed exactly what the MCP
// server sends (no hand-written copy of the format).
const WRAP_ID = 'abcdef0123456789abcdef0123456789';
const WRAP_LINE = buildPosixCommand(WRAP_ID, 'echo 中文-wrapped').line;
const BAD_ID = 'badc0de0badc0de0badc0de0badc0de0';
const BAD_LINE = `__wsm_${BAD_ID.slice(0, 8)}_p=WSM:${BAD_ID}:; __wsm_${BAD_ID.slice(0, 8)}_c=$(printf %s '====' | base64 -d); echo should-not-run`;

const html = String.raw`<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/xterm.css">
<script src="/xterm.js"></script>
</head><body>
<div id="host" style="width:700px;height:400px"></div>
<pre id="result">PENDING</pre>
<script src="/page-hook.js"></script>
<script>
const WRAPPER = ${JSON.stringify(WRAP_LINE)};
const BAD_WRAPPER = ${JSON.stringify(BAD_LINE)};
const WRAP_ID = ${JSON.stringify(WRAP_ID)};
const BAD_ID = ${JSON.stringify(BAD_ID)};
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
    const idB = tB.id;
    log('B1 instance discovered via window.term', tB.mode === 'instance' && tB.cols === 80 && tB.rows === 24, tB);
    // R01: switching from DOM reading to an instance changes the write channel,
    // so the old handle must be retired instead of silently reused.
    const staleB = await rpc('snapshot', { id, scrollback: false });
    log('B1b old DOM handle is retired after the instance appears', idB !== id && staleB.ok === false && /STALE_SESSION/.test(staleB.error || ''), { id, idB, staleB });
    r = await rpc('snapshot', { id: idB, scrollback: true });
    log('B2 instance snapshot readable', r.ok && r.result.mode === 'instance' && /\[root@fake ~\]#/.test(r.result.text), r);
    const ir = await rpc('input', { id: idB, data: 'echo inst-ok\r' });
    await sleep(120); await settle(term);
    r = await rpc('snapshot', { id: idB, scrollback: false });
    log('B3 instance input reaches shell', ir.ok && ir.result.mode !== 'dom' && r.result.text.includes('inst-ok'), { ir, text: r.result && r.result.text });

    // B4: run_command wrapper (exactly the string the MCP server sends), UTF-8 output, records
    await rpc('input', { id: idB, data: WRAPPER + '\r' });
    await sleep(150); await settle(term);
    r = await rpc('snapshot', { id: idB, scrollback: true });
    log(
      'B4 wrapper decodes, utf8 output, BEGIN/END records',
      r.result.text.includes('中文-wrapped') &&
        r.result.text.includes('WSM:' + WRAP_ID + ':B!') &&
        r.result.text.includes('WSM:' + WRAP_ID + ':E:0!'),
      r.result && r.result.text
    );

    // B4b: undecodable payload prints an ERR record and executes nothing
    await rpc('input', { id: idB, data: BAD_WRAPPER + '\r' });
    await sleep(120); await settle(term);
    r = await rpc('snapshot', { id: idB, scrollback: true });
    log(
      'B4b decode failure yields ERR record, no execution',
      r.result.text.includes('WSM:' + BAD_ID + ':ERR:DECODE!') &&
        !r.result.text.split('\n').some((l) => l.trim() === 'should-not-run'),
      r.result && r.result.text.slice(-600)
    );

    // B5: long wrapped lines merge into one logical line
    const long = 'X'.repeat(200);
    await rpc('input', { id: idB, data: 'echo ' + long + '\r' });
    await sleep(150); await settle(term);
    r = await rpc('snapshot', { id: idB, scrollback: true });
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
    log('D1 alt_screen reported', r.result.terminals.some((t) => t.cols === 40 && t.altScreen === true && t.screen === 'alternate'), r.result.terminals);
    r = await rpc('snapshot', { id: r.result.terminals.find((t) => t.cols === 40).id, scrollback: false });
    log('D2 snapshot reports screen=alternate', r.ok && r.result.screen === 'alternate', r.result);

    // Phase E: bad terminal id errors cleanly, unknown method errors cleanly
    r = await rpc('snapshot', { id: 't999', scrollback: false });
    log('E1 unknown terminal errors', r.ok === false && /terminal not found/.test(r.error || ''), r);
    r = await rpc('wat', {});
    log('E2 unknown method errors', r.ok === false && /unknown method/.test(r.error || ''), r);

    // Phase F (R6): removing and re-mounting a node must produce a fresh usable
    // handle, and the old handle must stop resolving.
    const hostEl = document.getElementById('host');
    hostEl.remove();
    await sleep(60);
    r = await rpc('list');
    const whileRemoved = r.result.terminals.some((t) => t.id === id);
    hostEl.remove();
    document.body.appendChild(hostEl);
    await settle(term); await sleep(80);
    r = await rpc('list');
    const remounted = r.result.terminals.find((t) => t.mode === 'instance' && t.cols === 80);
    const oldSnap = await rpc('snapshot', { id, scrollback: false });
    const newSnap = remounted ? await rpc('snapshot', { id: remounted.id, scrollback: false }) : { ok: false };
    log(
      'F1 re-mounted terminal is not listed while detached',
      whileRemoved === false,
      r.result.terminals
    );
    log(
      'F2 re-mounted terminal gets a fresh, readable handle; old id is rejected',
      !!remounted && remounted.id !== id && newSnap.ok === true && /\[root@fake ~\]#/.test(newSnap.result.text) && oldSnap.ok === false && /STALE_SESSION|terminal not found/.test(oldSnap.error || ''),
      { remounted, oldSnap, newSnap: newSnap.result && newSnap.result.text }
    );

    // R01: the same node is reused by a new instance. The old handle must be
    // retired even though list() was not called between the swap and the write.
    const swapHost = document.createElement('div');
    swapHost.className = 'xterm';
    swapHost.style.cssText = 'width:300px;height:80px';
    document.body.appendChild(swapHost);
    const swapState = { writes: [] };
    function fakeInstance(label) {
      const buf = {
        type: 'normal',
        cursorX: 0,
        cursorY: 0,
        length: 1,
        getLine(i) {
          return i === 0 ? { translateToString: () => label, isWrapped: false } : undefined;
        },
      };
      return {
        element: swapHost,
        cols: 40,
        rows: 5,
        buffer: { active: buf },
        write() {},
        onData() {},
        options: { disableStdin: false },
        _core: {
          coreService: {
            triggerDataEvent(data) {
              swapState.writes.push({ label, data });
            },
          },
        },
      };
    }
    const termA = fakeInstance('A');
    swapHost.__instance = termA;
    const listSwap = async () => (await rpc('list')).result.terminals.find((x) => x.cols === 40 && x.rows === 5);
    const swap1 = await listSwap();
    const oldSwapId = swap1 && swap1.id;
    // A pure layout change must not rotate the handle.
    swapHost.style.width = '320px';
    swapHost.style.height = '90px';
    const resizedList = await listSwap();
    log('R01 layout-only resize keeps the handle', !!resizedList && resizedList.id === oldSwapId, { oldSwapId, resizedList });
    const confirmOld = await rpc('confirm', { id: oldSwapId });
    const swap1b = await listSwap();
    log(
      'R05 confirmation is reported for the exact current handle',
      confirmOld.ok === true && confirmOld.result.confirmed === true && swap1b.confirmed === true,
      { confirmOld, swap1b }
    );
    // A loses the element and becomes unusable; B claims the same node.
    termA.element = null;
    termA.buffer = undefined;
    const termB = fakeInstance('B');
    swapHost.__instance = termB;
    const oldSwapSnap = await rpc('snapshot', { id: oldSwapId, scrollback: false });
    const oldSwapInput = await rpc('input', { id: oldSwapId, data: 'should-not-reach-B' });
    const swap2 = await listSwap();
    const newSwapId = swap2 && swap2.id;
    const reconfirmOld = await rpc('confirm', { id: oldSwapId });
    const newSwapInput = await rpc('input', { id: newSwapId, data: 'hello-B' });
    const newSwapSnap = await rpc('snapshot', { id: newSwapId, scrollback: false });
    log(
      'R01 same-node instance replacement retires the old handle and never writes the new instance',
      !!oldSwapId &&
        !!newSwapId &&
        oldSwapId !== newSwapId &&
        oldSwapSnap.ok === false &&
        oldSwapInput.ok === false &&
        /STALE_SESSION/.test(oldSwapInput.error || '') &&
        newSwapInput.ok === true &&
        newSwapSnap.ok === true &&
        newSwapSnap.result.text.includes('B') &&
        swapState.writes.length === 1 &&
        swapState.writes[0].label === 'B' &&
        swapState.writes[0].data === 'hello-B',
      { oldSwapId, newSwapId, oldSwapSnap, oldSwapInput, newSwapInput, newSwapSnap: newSwapSnap.result, writes: swapState.writes }
    );
    log(
      'R05 a replacement instance does not inherit confirmation',
      swap2 &&
        swap2.confirmed === false &&
        reconfirmOld.ok === false &&
        /STALE_SESSION/.test(reconfirmOld.error || ''),
      { swap2, reconfirmOld }
    );

    // R03: a channel that throws after being invoked must not fall through to a
    // second writer, and pre-dispatch read-only errors stay not-sent.
    const throwHost = document.createElement('div');
    throwHost.className = 'xterm';
    throwHost.style.cssText = 'width:300px;height:80px';
    document.body.appendChild(throwHost);
    const throwState = { core: 0, input: 0 };
    const throwTerm = {
      element: throwHost,
      cols: 40,
      rows: 4,
      buffer: { active: { type: 'normal', cursorX: 0, cursorY: 0, length: 0, getLine() {} } },
      write() {},
      onData() {},
      options: { disableStdin: false },
      input() {
        throwState.input++;
      },
      _core: {
        coreService: {
          triggerDataEvent() {
            throwState.core++;
            throw new Error('boom after dispatch');
          },
        },
      },
    };
    throwHost.__instance = throwTerm;
    const listThrow = async () => (await rpc('list')).result.terminals.find((x) => x.cols === 40 && x.rows === 4);
    const throwId = (await listThrow()).id;
    const throwRes = await rpc('input', { id: throwId, data: 'x' });
    throwTerm.options.disableStdin = true;
    const readOnlyRes = await rpc('input', { id: throwId, data: 'y' });
    log(
      'R03 post-dispatch throw reports DELIVERY_UNKNOWN with exactly one writer',
      throwRes.ok === false && /DELIVERY_UNKNOWN/.test(throwRes.error || '') && throwState.core === 1 && throwState.input === 0,
      { throwRes, throwState }
    );
    log(
      'R03 read-only refusal happens before dispatch',
      readOnlyRes.ok === false && /READ_ONLY/.test(readOnlyRes.error || '') && throwState.core === 1 && throwState.input === 0,
      { readOnlyRes, throwState }
    );

    // Phase G (R5): viewport reads are bounded and follow viewportY; history is separate.
    const rid = remounted && remounted.id;
    term.write('\x1b[2J\x1b[H');
    for (let i = 1; i <= 100; i++) term.write('L' + i + '\r\n');
    await settle(term); await sleep(150);
    r = await rpc('snapshot', { id: rid, scrollback: false });
    const vpLines = r.result.text ? r.result.text.split('\n') : [];
    log('G1 viewport read is bounded to ~24 rows', r.ok && vpLines.length <= 25, vpLines.length);
    r = await rpc('snapshot', { id: rid, scrollback: true });
    const histLines = r.result.text ? r.result.text.split('\n') : [];
    log('G2 history read still contains the scrollback', r.ok && histLines.length >= 100, histLines.length);
    term.scrollToTop();
    await settle(term); await sleep(150);
    r = await rpc('snapshot', { id: rid, scrollback: false });
    const topText = r.result.text || '';
    log('G3 scrolled viewport reads from the top, not the bottom', r.ok && !topText.includes('L100') && topText.includes('L1'), topText.split('\n').slice(0, 4));
    r = await rpc('snapshot', { id: rid, scrollback: false, view: 'tail' });
    const tailRows = r.result && r.result.text ? r.result.text.split('\n') : [];
    log('G4 tail read returns the buffer end while scrolled up', r.ok && tailRows.includes('L100') && !tailRows.includes('L1'), tailRows.slice(-4));
    term.scrollToBottom();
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
