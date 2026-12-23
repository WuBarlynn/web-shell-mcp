// Browser test for the manual-binding (DOM-grid) path of the page hook:
// a user-picked output root is read as rows, the picked input field receives
// synthesized keys, ambiguous/missing bindings are refused, and a binding that
// points at an xterm does not create a duplicate session.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const html = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>manual binding replica</title>
<link rel="stylesheet" href="/xterm.css">
<script src="/xterm.js"></script>
</head><body>
<div id="console-panel" class="c-relative">
  <div class="line">Last login: Wed Dec 23 09:00:00 2026 from 10.0.0.5</div>
  <div class="line">  spaced   text</div>
  <div class="line"></div>
  <div class="line">中文 <span>输出</span></div>
  <input id="sink" class="cursor-input" autocomplete="off">
</div>
<div id="decoy-panel">
  <div class="line">DECOY must not be read</div>
  <input id="decoy" autocomplete="off">
</div>
<div id="xpanel" style="width:400px;height:120px"></div>
<pre id="result">PENDING</pre>
<script src="/page-hook.js"></script>
<script>
const out = [];
function log(name, pass, detail) { out.push({ name, pass: !!pass, detail: pass ? undefined : detail }); }
(async () => {
  try {
    const term = new Terminal({ cols: 80, rows: 12 });
    term.open(document.getElementById('xpanel'));
    term.write('[root@xterm ~]# ');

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
    const BOUND = { read: { selector: '#console-panel' }, input: { selector: '#sink' } };
    const withBinding = (extra) => Object.assign({ binding: BOUND }, extra || {});
    const list = async (params) => (await rpc('list', params)).result;
    const snap = async (params) => await rpc('snapshot', params);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 1. Without a binding the DOM grid is not exposed.
    let r = await list({});
    log('B1 dom-grid is not listed without a binding', !(r.terminals || []).some((t) => t.mode === 'dom-grid'), r.terminals);

    // 2. The bound root is listed once, with row/column counts from the DOM.
    r = await list(withBinding());
    const bound = (r.terminals || []).find((t) => t.mode === 'dom-grid');
    log('B2 bound root listed as dom-grid', !!bound && bound.rows === 4 && bound.cols >= 10, r.terminals);

    // 3. Snapshot reads only the bound root, keeps spaces/blank rows/CJK.
    let s = await snap(withBinding({ id: bound && bound.id }));
    const text = (s.result && s.result.text) || '';
    log('B3 bound snapshot reads expected rows', s.ok && text.split('\n').length === 4, s);
    log('B4 leading spaces preserved', text.includes('\n  spaced   text\n'), text);
    log('B5 blank row and CJK row preserved', text.includes('中文 输出') && text.split('\n')[2] === '', text);
    log('B6 decoy panel text is not mixed in', !text.includes('DECOY'), text);

    // 4. Input goes to the bound field only.
    document.getElementById('sink').value = '';
    const decoy = document.getElementById('decoy');
    decoy.value = '';
    let sinkKeydowns = 0;
    let decoyKeydowns = 0;
    document.getElementById('sink').addEventListener('keydown', () => sinkKeydowns++);
    decoy.addEventListener('keydown', () => decoyKeydowns++);
    let i = await rpc('input', withBinding({ id: bound && bound.id, data: 'echo bound\r' }));
    log('B7 bound input delivers synthetic keys', i.ok === true && document.getElementById('sink').value === 'echo bound', i);
    log('B8 decoy input untouched', decoy.value === '' && decoyKeydowns === 0, { value: decoy.value, decoyKeydowns });
    log('B9 key events reached the bound field', sinkKeydowns > 0, sinkKeydowns);

    // 5. A terminal bound without an input field must refuse input.
    document.getElementById('sink').value = '';
    const noInput = { read: { selector: '#console-panel' } };
    const refused = await rpc('input', { binding: noInput, id: bound && bound.id, data: 'echo nope\r' });
    log('B10 input without a bound field is refused', refused.ok === false && /INPUT_AMBIGUOUS/.test(refused.error || ''), refused);
    log('B11 refused input leaves the field empty', document.getElementById('sink').value === '', document.getElementById('sink').value);

    // 6. A binding pointing at an xterm does not duplicate the session.
    const xBound = { read: { selector: '#xpanel' } };
    r = await list({ binding: xBound });
    const generic = (r.terminals || []).filter((t) => t.mode === 'instance' || t.mode === 'dom');
    const dupes = (r.terminals || []).filter((t) => t.mode === 'dom-grid');
    log('B12 xterm binding does not create a dom-grid duplicate', generic.length === 1 && dupes.length === 0, r.terminals);

    // 7. A selector matching several nodes is refused instead of guessed.
    r = await list({ binding: { read: { selector: '#console-panel .line' } } });
    log('B13 ambiguous selector is not bound', !(r.terminals || []).some((t) => t.mode === 'dom-grid'), r.terminals);

    // 8. Guided pick: clicking a row expands to the terminal panel.
    const rootPick = rpc('pick', { step: 'root' });
    await sleep(30);
    document.querySelector('#console-panel .line').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const picked = await rootPick;
    const pickedSel = picked.result && picked.result.selector;
    log('B14 pick root returns a unique selector and counts', picked.ok && !!pickedSel && picked.result.preview.rows === 4 && picked.result.preview.matches === 1, picked);
    r = await list({ binding: { read: { selector: pickedSel } } });
    log('B15 picked selector works for listing', (r.terminals || []).some((t) => t.mode === 'dom-grid' && t.rows === 4), r.terminals);

    // 9. Guided pick for the input field.
    const inputPick = rpc('pick', { step: 'input' });
    await sleep(30);
    document.getElementById('sink').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const inputPicked = await inputPick;
    log('B16 pick input returns a unique selector', inputPicked.ok && /^input#sink$/.test(inputPicked.result.selector || ''), inputPicked);

    // 10. Escape cancels a root pick; on the input step it skips the binding.
    const cancelled = rpc('pick', { step: 'root' });
    await sleep(20);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const cancelRes = await cancelled;
    log('B17 Escape cancels the root pick', cancelRes.ok === false && /PICK_CANCELLED/.test(cancelRes.error || ''), cancelRes);

    const skipped = rpc('pick', { step: 'input' });
    await sleep(20);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const skipRes = await skipped;
    log('B18 Escape skips the input pick', skipRes.ok === true && skipRes.result.skipped === true, skipRes);
  } catch (e) {
    out.push({ name: 'EXCEPTION', pass: false, detail: String((e && e.stack) || e) });
  }
  await fetch('/result', { method: 'POST', body: JSON.stringify(out) });
  document.getElementById('result').textContent = JSON.stringify(out);
})();
</script></body></html>`;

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
  } else if (url === '/page-hook.js') {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end(fs.readFileSync(path.join(root, 'packages/extension/dist/page-hook.js')));
  } else if (url === '/xterm.js') {
    res.writeHead(200, { 'content-type': 'application/javascript' });
    res.end(fs.readFileSync(path.join(root, 'node_modules/@xterm/xterm/lib/xterm.js')));
  } else if (url === '/xterm.css') {
    res.writeHead(200, { 'content-type': 'text/css' });
    res.end(fs.readFileSync(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css')));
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
  const d = r.detail === undefined ? '' : String(JSON.stringify(r.detail));
  console.log((r.pass ? 'ok - ' : 'FAIL - ') + r.name + (r.pass ? '' : ' :: ' + d.slice(0, 900)));
  if (!r.pass) failed++;
}
console.log(failed ? `\n${failed} FAILED` : '\nDOM-GRID E2E PASS');
process.exit(failed ? 1 : 0);
