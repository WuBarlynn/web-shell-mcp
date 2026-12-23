// Browser test for the canvas-text and hterm paths of the page hook, using
// replicas of real-world terminal rendering: per-char fillText on a 2D canvas
// drawn by a xcloud-style app (hidden textarea, keyCode/which key handlers),
// and hterm-style <x-screen>/<x-row> custom elements with shadow DOM.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPosixCommand } from '../packages/mcp-server/dist/command/profiles/posix.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// Real wrapper built by the MCP server, so every replica decodes the same bytes
// the server really sends.
const WRAP_ID = 'abcdef0123456789abcdef0123456789';
const WRAP_LINE = buildPosixCommand(WRAP_ID, 'echo 中文-wrapped').line;
const BAD_ID = 'badc0de0badc0de0badc0de0badc0de0';
const BAD_LINE = `__wsm_${BAD_ID.slice(0, 8)}_p=WSM:${BAD_ID}:; __wsm_${BAD_ID.slice(0, 8)}_c=$(printf %s '====' | base64 -d); echo should-not-run`;

const html = String.raw`<!doctype html><html><head><meta charset="utf-8"><title>canvas terminal replica</title></head><body>
<div id="stage"></div>
<pre id="result">PENDING</pre>
<script src="/page-hook.js"></script>
<script>
const WRAPPER = ${JSON.stringify(WRAP_LINE)};
const BAD_WRAPPER = ${JSON.stringify(BAD_LINE)};
const WRAP_ID = ${JSON.stringify(WRAP_ID)};
const BAD_ID = ${JSON.stringify(BAD_ID)};
const out = [];
function log(name, pass, detail) { out.push({ name, pass: !!pass, detail: pass ? undefined : detail }); }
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
(async () => {
  try {
    // ---------- xcloud-style canvas terminal replica ----------
    const COLS = 80, ROWS = 24, CW = 10, CH = 18;
    const host = document.createElement('div');
    host.style.cssText = 'width:' + COLS * CW + 'px;height:' + ROWS * CH + 'px';
    const canvas = document.createElement('canvas');
    canvas.width = COLS * CW; canvas.height = ROWS * CH;
    const ta = document.createElement('textarea');
    ta.className = 'hidden-input';
    ta.style.cssText = 'position:absolute;left:-9999px;top:0;width:1px;height:1px';
    host.appendChild(canvas);
    host.appendChild(ta);
    document.getElementById('stage').appendChild(host);
    const ctx = canvas.getContext('2d');
    let lines = ['Welcome to the cloud terminal replica', 'Last login: Mon Dec 22 10:00:00 2026 from 10.0.0.1'];
    let cur = '';
    let hanging = false;
    const PROMPT = '[root@fake ~]# ';

    const isWide = (ch) => { const c = ch.codePointAt(0); return (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6); };
    function dcol(str) { let n = 0; for (const ch of str) n += isWide(ch) ? 2 : 1; return n; }
    function visualRows() {
      const all = lines.concat([PROMPT + cur]);
      const rows = [];
      for (const l of all) {
        if (l === '') { rows.push(''); continue; }
        // chunk by display columns (wide chars take 2 cells, like real terminals)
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
        // background run for the row (like cloud desktop drawRect)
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
      // block cursor drawn over the cell (inverted char), like sshCursor redraw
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
        else if (line.trim()) o.push('ran: ' + line);
      }
      return { o, exit };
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
      if (k === 8 || k === 127) { e.preventDefault(); if (cur) { cur = cur.slice(0, -1); draw(); } return; }
      if (k === 9) { e.preventDefault(); cur += '\t'; draw(); return; }
    });
    ta.addEventListener('keypress', (e) => {
      if (e.ctrlKey) return;
      const ch = String.fromCharCode(e.which || e.charCode || e.keyCode);
      if (ch >= ' ') { cur += ch; draw(); }
    });
    draw();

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
    const snap = async (id) => (await rpc('snapshot', { id, scrollback: false })).result;

    // 1. canvas terminal discovery
    let r = await rpc('list');
    let t = (r.result.terminals || []).find((x) => x.mode === 'canvas');
    log('C1 canvas terminal discovered', !!t && t.cols >= 70 && t.rows >= 1, r.result);
    const cid = t && t.id;
    let s = await snap(cid);
    log('C2 canvas snapshot shows prompt', s && /\[root@fake ~\]#/.test(s.text), s);

    // 2. typed input through hidden textarea -> keydown/keypress -> shell
    await rpc('input', { id: cid, data: 'echo canvas-ok\r' });
    await sleep(50);
    s = await snap(cid);
    log('C3 canvas input executes (echo)', s && s.text.split('\n').some((l) => l.trim() === 'canvas-ok'), s && s.text);
    log('C3b canvas input not duplicated by keypress', s && s.text.split('\n').filter((l) => l.trim() === 'canvas-ok').length === 1, s && s.text);

    // 3. spaces and CJK wide chars align correctly in the grid
    await rpc('input', { id: cid, data: 'echo a  b\r' });
    await sleep(50);
    s = await snap(cid);
    log('C4 multiple spaces preserved', s && s.text.split('\n').some((l) => l.trim() === 'a  b'), s && s.text);
    await rpc('input', { id: cid, data: 'echo 中文 输出\r' });
    await sleep(50);
    s = await snap(cid);
    log('C5 CJK wide chars aligned', s && s.text.split('\n').some((l) => l.trim() === '中文 输出'), s && s.text);

    // 4. cursor block drawn over a char does not lose the char
    await rpc('input', { id: cid, data: 'abc' });
    await sleep(50);
    s = await snap(cid);
    log('C6 block cursor over char keeps text', s && /\[root@fake ~\]# abc/.test(s.text), s && s.text);
    await rpc('input', { id: cid, data: '\x03' });
    await sleep(50);

    // 5. real run_command wrapper through canvas keys (base64 + quotes + utf8 + records)
    await rpc('input', { id: cid, data: WRAPPER + '\r' });
    await sleep(80);
    s = await snap(cid);
    log(
      'C7 wrapper works on canvas terminal (output + BEGIN/END)',
      s && s.text.includes('中文-wrapped') && s.text.includes('WSM:' + WRAP_ID + ':B!') && s.text.includes('WSM:' + WRAP_ID + ':E:0!'),
      s && s.text
    );

    // 5b. undecodable payload prints ERR and executes nothing
    await rpc('input', { id: cid, data: BAD_WRAPPER + '\r' });
    await sleep(80);
    s = await snap(cid);
    log(
      'C7b decode failure yields ERR record on canvas',
      s && s.text.includes('WSM:' + BAD_ID + ':ERR:DECODE!') && !s.text.split('\n').some((l) => l.trim() === 'should-not-run'),
      s && s.text
    );

    // 6. output long enough to scroll/normal wrap: marker still visible after
    await rpc('input', { id: cid, data: 'echo ' + 'y'.repeat(120) + '\r' });
    await sleep(80);
    s = await snap(cid);
    log('C8 wrapped long line rows present', s && s.text.includes('y'.repeat(40)), s && s.text.slice(-300));

    // 7. ctrl+c via named key bytes
    await rpc('input', { id: cid, data: '\x03' });
    await sleep(30);
    s = await snap(cid);
    log('C9 ctrl+c produces ^C and prompt', s && s.text.includes('^C') && /\[root@fake ~\]#/.test(s.text), s && s.text);

    // 8. drawImage self-copy shifts captured text (scroll/copy path)
    const c2 = document.createElement('canvas');
    c2.width = 800; c2.height = 100;
    c2.style.cssText = 'width:800px;height:100px';
    document.getElementById('stage').appendChild(c2);
    const x2 = c2.getContext('2d');
    x2.font = '15px monospace'; x2.textBaseline = 'top'; x2.fillStyle = '#fff';
    for (let i = 0; i < 40; i++) {
      x2.fillText('A', i * 10, 2);
      x2.fillText('B', i * 10, 20);
    }
    await sleep(30);
    r = await rpc('list');
    const t2 = (r.result.terminals || []).find((x) => x.mode === 'canvas' && x.width === 800 && x.height === 100);
    log('C10 second canvas discovered', !!t2, r.result.terminals);
    if (t2) {
      let s2 = await snap(t2.id);
      const before = s2 && s2.text;
      x2.drawImage(c2, 0, 18, 800, 18, 0, 0, 800, 18);
      await sleep(20);
      s2 = await snap(t2.id);
      const afterCopy = s2 && s2.text;
      // bottom row is then repainted (cleared) by the app, like scroll handling
      x2.fillStyle = '#000';
      x2.fillRect(0, 18, 800, 18);
      for (let i = 0; i < 40; i++) x2.fillText('C', i * 10, 20);
      await sleep(20);
      s2 = await snap(t2.id);
      log(
        'C11 drawImage self-copy shifts model, repaint replaces',
        before && before.split('\n')[0].startsWith('AAA') &&
          afterCopy && afterCopy.split('\n').length === 2 && afterCopy.split('\n')[0].startsWith('BBB') &&
          s2 && s2.text.split('\n').length === 2 && s2.text.split('\n')[0].startsWith('BBB') && s2.text.split('\n')[1].startsWith('CCC'),
        { before, afterCopy, after: s2 && s2.text }
      );
    }
    c2.remove();

    // ---------- C12: 3-arg drawImage offset + resize reset ----------
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = 360;
    srcCanvas.height = 120;
    srcCanvas.style.cssText = 'width:360px;height:120px';
    const dstCanvas = document.createElement('canvas');
    dstCanvas.width = 400;
    dstCanvas.height = 200;
    dstCanvas.style.cssText = 'width:400px;height:200px';
    document.getElementById('stage').append(srcCanvas, dstCanvas);
    const sctx2 = srcCanvas.getContext('2d');
    sctx2.font = '15px monospace';
    sctx2.textBaseline = 'top';
    sctx2.fillStyle = '#fff';
    sctx2.fillText('OFFSET', 10, 10);
    const dctx2 = dstCanvas.getContext('2d');
    dctx2.font = '15px monospace';
    dctx2.textBaseline = 'top';
    dctx2.fillStyle = '#fff';
    dctx2.fillText('OLD', 0, 0);
    // Enough glyphs for the model to cross the "text terminal" threshold.
    for (let i = 0; i < 20; i++) sctx2.fillText('SRC' + i, 10 + i * 12, 60);
    for (let i = 0; i < 20; i++) dctx2.fillText('D' + i, 200 + i * 8, 150);
    await sleep(30);
    r = await rpc('list');
    const dstT = (r.result.terminals || []).find((t) => t.mode === 'canvas' && t.width === 400 && t.height === 200);
    log('C12 offset/resize canvas discovered', !!dstT, r.result.terminals);
    if (dstT) {
      dctx2.drawImage(srcCanvas, 50, 80);
      await sleep(30);
      s = await snap(dstT.id);
      const offsetText = (s && s.text) || '';
      log(
        'C12 three-argument drawImage keeps the destination offset',
        offsetText.includes('OFFSET') && offsetText.trimStart().startsWith('OLD') && offsetText.indexOf('OFFSET') > 0,
        offsetText
      );
      dctx2.fillStyle = '#000';
      dctx2.fillRect(0, 0, 400, 200);
      dctx2.fillStyle = '#fff';
      dctx2.fillText('RESIZED', 5, 20);
      await sleep(20);
      dstCanvas.width = 460;
      dctx2.font = '15px monospace';
      dctx2.fillText('NEW', 5, 20);
      await sleep(20);
      s = await snap(dstT.id);
      const resizedText = (s && s.text) || '';
      log('C12 canvas resize drops the previous text model', resizedText.includes('NEW') && !resizedText.includes('RESIZED') && !resizedText.includes('OFFSET'), resizedText);
    }

    // ---------- hterm-style replica (<x-screen> + <x-row>, shadow DOM) ----------
    const hHost = document.createElement('div');
    hHost.style.cssText = 'width:640px;height:144px';
    document.getElementById('stage').appendChild(hHost);
    const screen = document.createElement('x-screen');
    screen.style.cssText = 'display:block;width:640px;height:144px';
    const sr = screen.attachShadow({ mode: 'open' });
    hHost.appendChild(screen);
    const hta = document.createElement('textarea');
    hta.style.cssText = 'position:absolute;left:-9999px;top:0';
    hHost.appendChild(hta);
    const H_ROWS = 8;
    let hlines = ['[root@h ~]# '];
    let hcur = '';
    let hhanging = false;
    function hrender() {
      const rows = hlines.concat([hcur ? '[root@h ~]# ' + hcur : '']);
      while (sr.children.length < H_ROWS) sr.appendChild(document.createElement('x-row'));
      for (let i = 0; i < H_ROWS; i++) {
        const rowEl = sr.children[i];
        // mix: plain textContent rows and rows with their own shadow root
        if (i % 2 === 1) {
          let rsr = rowEl.shadowRoot;
          if (!rsr) rsr = rowEl.attachShadow({ mode: 'open' });
          rsr.textContent = rows[i] || '';
        } else {
          rowEl.textContent = rows[i] || '';
        }
      }
    }
    hrender();
    function hexec(cmd) {
      const w = parseWrapper(cmd);
      if (!w.decoded) { hlines.push('WSM:' + w.id + ':ERR:DECODE!'); hlines = hlines.slice(-(H_ROWS - 1)); hrender(); return; }
      if (w.id) hlines.push('WSM:' + w.id + ':B!');
      if (w.real === 'hang') { hhanging = true; hlines = hlines.slice(-(H_ROWS - 1)); hrender(); return; }
      let exit = 0; const o = [];
      for (const line of w.real.split('\n')) {
        if (line.startsWith('echo ')) o.push(line.slice(5));
        else if (line === 'fail') { o.push('boom'); exit = 1; }
        else if (line.trim()) o.push('ran: ' + line);
      }
      for (const l of o) hlines.push(l);
      if (w.id) hlines.push('WSM:' + w.id + ':E:' + exit + '!');
      hlines = hlines.slice(-(H_ROWS - 1));
      hrender();
    }
    hta.addEventListener('keydown', (e) => {
      const k = e.which || e.keyCode;
      if (e.ctrlKey && k === 67) { e.preventDefault(); hcur = ''; hhanging = false; hlines.push('^C'); hrender(); return; }
      if (k === 13) { e.preventDefault(); const cmd = hcur; hcur = ''; hlines.push('[root@h ~]# ' + cmd); hexec(cmd); return; }
      if (k === 8) { e.preventDefault(); hcur = hcur.slice(0, -1); hrender(); return; }
    });
    hta.addEventListener('keypress', (e) => {
      if (e.ctrlKey) return;
      const ch = String.fromCharCode(e.which || e.charCode || e.keyCode);
      if (ch >= ' ') { hcur += ch; hrender(); }
    });

    await sleep(30);
    r = await rpc('list');
    const ht = (r.result.terminals || []).find((x) => x.mode === 'hterm');
    log('H1 hterm screen discovered', !!ht, r.result.terminals);
    if (ht) {
      s = await snap(ht.id);
      log('H2 hterm snapshot reads shadow rows', s && s.text.includes('[root@h ~]#'), s);
      await rpc('input', { id: ht.id, data: 'echo hterm-ok\r' });
      await sleep(50);
      s = await snap(ht.id);
      log('H3 hterm input executes', s && s.text.split('\n').some((l) => l.trim() === 'hterm-ok'), s && s.text);
      await rpc('input', { id: ht.id, data: WRAPPER + '\r' });
      await sleep(50);
      s = await snap(ht.id);
      log('H4 hterm wrapper works', s && s.text.includes('中文-wrapped') && s.text.includes('WSM:' + WRAP_ID + ':E:0!'), s && s.text);
    }

    // ---------- input-event driven terminal replica (text only via textarea value + input event) ----------
    const iHost = document.createElement('div');
    iHost.style.cssText = 'width:640px;height:144px';
    document.getElementById('stage').appendChild(iHost);
    const iScreen = document.createElement('x-screen');
    iScreen.style.cssText = 'display:block;width:640px;height:144px';
    const isr = iScreen.attachShadow({ mode: 'open' });
    iHost.appendChild(iScreen);
    const ita = document.createElement('textarea');
    ita.style.cssText = 'position:absolute;left:-9999px;top:0';
    iHost.appendChild(ita);
    const I_ROWS = 8;
    let ilines = [];
    let icur = '';
    function irender() {
      const rows = ilines.concat(['[root@i ~]# ' + icur]);
      while (isr.children.length < I_ROWS) isr.appendChild(document.createElement('x-row'));
      for (let i = 0; i < I_ROWS; i++) isr.children[i].textContent = rows[i] || '';
    }
    irender();
    function iexec(cmd) {
      const w = parseWrapper(cmd);
      if (!w.decoded) { ilines.push('WSM:' + w.id + ':ERR:DECODE!'); ilines = ilines.slice(-(I_ROWS - 1)); irender(); return; }
      if (w.id) ilines.push('WSM:' + w.id + ':B!');
      if (w.real === 'hang') { ilines = ilines.slice(-(I_ROWS - 1)); irender(); return; }
      let exit = 0; const o = [];
      for (const line of w.real.split('\n')) {
        if (line.startsWith('echo ')) o.push(line.slice(5));
        else if (line === 'fail') { o.push('boom'); exit = 1; }
        else if (line.trim()) o.push('ran: ' + line);
      }
      for (const l of o) ilines.push(l);
      if (w.id) ilines.push('WSM:' + w.id + ':E:' + exit + '!');
      ilines = ilines.slice(-(I_ROWS - 1));
      irender();
    }
    // printable text arrives ONLY through the 'input' event (reads textarea.value)
    ita.addEventListener('input', () => {
      const v = ita.value;
      ita.value = '';
      if (!v) return;
      icur += v;
      irender();
    });
    ita.addEventListener('keydown', (e) => {
      const k = e.which || e.keyCode;
      if (e.ctrlKey && k === 67) { e.preventDefault(); icur = ''; ilines.push('^C'); irender(); return; }
      if (k === 13) { e.preventDefault(); const cmd = icur; icur = ''; ilines.push('[root@i ~]# ' + cmd); iexec(cmd); return; }
      if (k === 8) { e.preventDefault(); icur = icur.slice(0, -1); irender(); return; }
    });
    await sleep(30);
    r = await rpc('list');
    const hterms = (r.result.terminals || []).filter((x) => x.mode === 'hterm');
    let iid = null;
    for (const h of hterms) {
      const sn = await snap(h.id);
      if (sn && sn.text.includes('[root@i ~]#')) { iid = h.id; break; }
    }
    log('I1 input-event terminal discovered', !!iid, r.result.terminals);
    if (iid) {
      await rpc('input', { id: iid, data: 'echo input-ok\r' });
      await sleep(50);
      s = await snap(iid);
      log('I2 input-event path delivers printable text', s && s.text.split('\n').some((l) => l.trim() === 'input-ok'), s && s.text);
      await rpc('input', { id: iid, data: WRAPPER + '\r' });
      await sleep(50);
      s = await snap(iid);
      log('I3 wrapper works via input events', s && s.text.includes('中文-wrapped') && s.text.includes('WSM:' + WRAP_ID + ':E:0!'), s && s.text);
    }

    // ---------- xcloud-style replica: related-structure DOM with a decoy input before the hidden cursorInput textarea, document-level handlers ----------
    const xHost = document.createElement('div');
    xHost.className = 'c-relative';
    xHost.style.cssText = 'position:relative;width:800px;height:432px';
    const xWrap = document.createElement('div');
    xWrap.className = 'display-wrap ssh';
    const xDisplay = document.createElement('div');
    xDisplay.className = 'display html5';
    const xCanvas = document.createElement('canvas');
    xCanvas.width = 80 * 10;
    xCanvas.height = 24 * 18;
    xDisplay.appendChild(xCanvas);
    xWrap.appendChild(xDisplay);
    const xWb = document.createElement('div');
    xWb.className = 'whiteboard_text_container';
    const xWbInput = document.createElement('input');
    xWbInput.id = 'whiteboard_text';
    xWbInput.className = 'whiteboard_text';
    xWbInput.placeholder = '请输入';
    xWb.appendChild(xWbInput);
    const xHidden = document.createElement('div');
    xHidden.className = 'hidden-input-div';
    const xTa = document.createElement('textarea');
    xTa.className = 'cursorInput';
    xTa.setAttribute('autocomplete', 'off');
    xTa.style.cssText = 'position:absolute;left:-9999px;top:0';
    xHidden.appendChild(xTa);
    xHost.append(xWrap, xWb, xHidden);
    document.getElementById('stage').appendChild(xHost);
    const XPROMPT = '[root@x ~]# ';
    let xlines = ['Welcome to the xcloud replica', 'Last login: Tue Dec 22 10:00:00 2026 from 10.0.0.2'];
    let xcur = '';
    const xCtx = xCanvas.getContext('2d');
    function xdraw() {
      xCtx.clearRect(0, 0, xCanvas.width, xCanvas.height);
      xCtx.font = '15px monospace';
      xCtx.textBaseline = 'top';
      const rows = xlines.concat([XPROMPT + xcur]).slice(-24);
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r], y = r * 18;
        if (!row) continue;
        xCtx.fillStyle = 'rgb(0,0,0)';
        xCtx.fillRect(0, y - 1, Math.max(10, row.length * 10), 18);
        xCtx.fillStyle = 'rgb(240,240,240)';
        // Advance by display columns so CJK glyphs occupy two cells, like the
        // real xcloud renderer.
        let dc = 0;
        for (const ch of row) {
          if (ch !== ' ') xCtx.fillText(ch, dc * 10, y + 2);
          dc += isWide(ch) ? 2 : 1;
        }
      }
    }
    function xexec(cmd) {
      const w = parseWrapper(cmd);
      if (!w.decoded) { xlines.push('WSM:' + w.id + ':ERR:DECODE!'); xdraw(); return; }
      if (w.id) xlines.push('WSM:' + w.id + ':B!');
      let exit = 0; const o = [];
      for (const line of w.real.split('\n')) {
        if (line.startsWith('echo ')) o.push(line.slice(5));
        else if (line === 'fail') { o.push('boom'); exit = 1; }
        else if (line.trim()) o.push('ran: ' + line);
      }
      for (const l of o) xlines.push(l);
      if (w.id) xlines.push('WSM:' + w.id + ':E:' + exit + '!');
      xdraw();
    }
    // xcloud-style guards: document-level listeners, and INPUT/TEXTAREA targets
    // are ignored unless they are the cursorInput textarea.
    function xAllowed(t) {
      if (!t || !t.tagName) return true;
      if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return (t.className || '').includes('cursorInput');
      return true;
    }
    function xInScope(t) {
      return t === xCanvas || t === xTa || (t && xHost.contains(t));
    }
    document.addEventListener('keydown', (e) => {
      if (!xInScope(e.target) || !xAllowed(e.target)) return;
      const k = e.which || e.keyCode;
      if (e.ctrlKey && k === 67) { e.preventDefault(); xcur = ''; xlines.push('^C'); xdraw(); return; }
      if (k === 13) { e.preventDefault(); const cmd = xcur; xcur = ''; xlines.push(XPROMPT + cmd); xexec(cmd); return; }
      if (k === 8) { e.preventDefault(); xcur = xcur.slice(0, -1); xdraw(); return; }
      if (k === 9) { e.preventDefault(); xcur += '\t'; xdraw(); return; }
      if (e.key && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        xcur += e.key;
        xdraw();
      }
    });
    document.addEventListener('keypress', (e) => {
      if (!xInScope(e.target) || !xAllowed(e.target)) return;
      if (e.ctrlKey) return;
      const ch = String.fromCharCode(e.which || e.charCode || e.keyCode);
      if (!ch || ch < ' ') return;
      xcur += ch;
      xdraw();
    });
    xdraw();
    await sleep(30);
    r = await rpc('list');
    let xid = null;
    for (const c of (r.result.terminals || []).filter((x) => x.mode === 'canvas')) {
      const sn = await snap(c.id);
      if (sn && sn.text.includes('[root@x ~]#')) { xid = c.id; break; }
    }
    log('X1 xcloud-layout canvas discovered', !!xid, r.result.terminals);
    if (xid) {
      const xin = await rpc('input', { id: xid, data: 'echo xcloud-ok\r' });
      await sleep(60);
      s = await snap(xid);
      log('X2 keys reach document handlers with cursorInput target', s && s.text.split('\n').some((l) => l.trim() === 'xcloud-ok'), { input: xin, text: s && s.text });
      log('X2b no duplicate delivery (keypress skipped after preventDefault)', s && s.text.split('\n').filter((l) => l.trim() === 'xcloud-ok').length === 1 && !s.text.includes('eecchhoo'), s && s.text);
      log('X2c decoy whiteboard input untouched', xWbInput.value === '', xWbInput.value);
      await rpc('input', { id: xid, data: WRAPPER + '\r' });
      await sleep(60);
      s = await snap(xid);
      log('X3 wrapper works on xcloud-layout terminal', s && s.text.includes('中文-wrapped') && s.text.includes('WSM:' + WRAP_ID + ':E:0!'), s && s.text);
    }

    // ---------- ambiguous input targets must be refused, not guessed ----------
    const aHost = document.createElement('div');
    aHost.style.cssText = 'position:relative;width:800px;height:200px';
    const aCanvas = document.createElement('canvas');
    aCanvas.width = 800;
    aCanvas.height = 200;
    const aTa1 = document.createElement('textarea');
    aTa1.style.cssText = 'position:absolute;left:-9999px;top:0';
    const aTa2 = document.createElement('textarea');
    aTa2.style.cssText = 'position:absolute;left:-9999px;top:0';
    aHost.append(aCanvas, aTa1, aTa2);
    document.getElementById('stage').appendChild(aHost);
    const aCtx = aCanvas.getContext('2d');
    aCtx.font = '15px monospace';
    aCtx.textBaseline = 'top';
    aCtx.fillStyle = '#eee';
    for (let r0 = 0; r0 < 6; r0++) for (let c0 = 0; c0 < 30; c0++) aCtx.fillText('x', c0 * 10, r0 * 18 + 2);
    await sleep(60);
    r = await rpc('list');
    const amb = (r.result.terminals || []).find((t) => t.mode === 'canvas' && t.height === 200);
    log('X4 ambiguous-input canvas discovered', !!amb, r.result.terminals);
    if (amb) {
      const aIn = await rpc('input', { id: amb.id, data: 'echo nope\r' });
      log('X4b ambiguous input targets are refused', aIn.ok === false && /INPUT_AMBIGUOUS/.test(aIn.error || ''), aIn);
      log('X4c no keystrokes reached either field', aTa1.value === '' && aTa2.value === '', { a: aTa1.value, b: aTa2.value });
    }

    // ---------- R02: input search must stay inside the terminal panel ----------
    function boundaryScreen(label) {
      const screen = document.createElement('x-screen');
      screen.style.cssText = 'display:block;width:320px;height:72px';
      const sr = screen.attachShadow({ mode: 'open' });
      for (const text of [label, 'second row']) {
        const row = document.createElement('x-row');
        row.textContent = text;
        sr.appendChild(row);
      }
      return screen;
    }
    async function htermIdByText(text) {
      const rr = await rpc('list');
      for (const h of (rr.result.terminals || []).filter((x) => x.mode === 'hterm')) {
        const sn = await snap(h.id);
        if (sn && sn.text.includes(text)) return h.id;
      }
      return null;
    }
    function watchField(field) {
      const hits = { focus: 0, keydown: 0, input: 0 };
      field.addEventListener('focus', () => hits.focus++);
      field.addEventListener('keydown', () => hits.keydown++);
      field.addEventListener('input', () => hits.input++);
      return hits;
    }

    // A. terminal panel has no input; body has a unique ordinary text field.
    const outHost = document.createElement('div');
    outHost.style.cssText = 'width:340px;height:80px';
    document.body.appendChild(outHost);
    outHost.appendChild(boundaryScreen('OUTSIDE-SCREEN'));
    const outsideField = document.createElement('input');
    outsideField.id = 'outside-field';
    document.body.appendChild(outsideField);
    const outsideHits = watchField(outsideField);
    // Remove the field after the test so later fixtures cannot see it.
    outsideField.value = '';
    await sleep(30);
    const outsideId = await htermIdByText('OUTSIDE-SCREEN');
    const outsideIn = outsideId ? await rpc('input', { id: outsideId, data: 'demo' }) : { ok: false, error: 'missing' };
    log('R02 panel without input refuses instead of using a body field', outsideIn.ok === false && /INPUT_AMBIGUOUS/.test(outsideIn.error || ''), outsideIn);
    log(
      'R02 outside field receives no focus/keys/input/value',
      outsideField.value === '' && outsideHits.focus === 0 && outsideHits.keydown === 0 && outsideHits.input === 0,
      { value: outsideField.value, hits: outsideHits }
    );
    outsideField.remove();

    // B. split panes: the second screen has no input, the first one does.
    const splitHost = document.createElement('div');
    splitHost.style.cssText = 'display:flex;gap:10px';
    const paneA = document.createElement('div');
    const paneB = document.createElement('div');
    splitHost.append(paneA, paneB);
    document.body.appendChild(splitHost);
    const paneInput = document.createElement('textarea');
    paneInput.style.cssText = 'position:absolute;left:-9999px;top:0';
    paneA.append(boundaryScreen('SPLIT-A'), paneInput);
    paneB.append(boundaryScreen('SPLIT-B'));
    const paneHits = watchField(paneInput);
    paneInput.value = '';
    await sleep(30);
    const splitBId = await htermIdByText('SPLIT-B');
    const splitIn = splitBId ? await rpc('input', { id: splitBId, data: 'wrong-pane' }) : { ok: false, error: 'missing' };
    log('R02 sibling pane input is not borrowed', splitIn.ok === false && /INPUT_AMBIGUOUS/.test(splitIn.error || ''), splitIn);
    log(
      'R02 sibling input receives no focus/keys/input/value',
      paneInput.value === '' && paneHits.focus === 0 && paneHits.keydown === 0 && paneHits.input === 0,
      { value: paneInput.value, hits: paneHits }
    );
    splitHost.remove();

    // C. panel contains only a visible search box: it is not an IME sink.
    const searchHost = document.createElement('div');
    searchHost.style.cssText = 'width:340px;height:80px';
    const searchScreen = boundaryScreen('SEARCH-SCREEN');
    const searchField = document.createElement('input');
    searchField.placeholder = '搜索';
    searchHost.append(searchScreen, searchField);
    document.body.appendChild(searchHost);
    const searchHits = watchField(searchField);
    searchField.value = '';
    await sleep(30);
    const searchId = await htermIdByText('SEARCH-SCREEN');
    const searchIn = searchId ? await rpc('input', { id: searchId, data: 'not-a-search' }) : { ok: false, error: 'missing' };
    log('R02 visible search box is not used as a terminal sink', searchIn.ok === false && /INPUT_AMBIGUOUS/.test(searchIn.error || ''), searchIn);
    log(
      'R02 search box receives no focus/keys/input/value',
      searchField.value === '' && searchHits.focus === 0 && searchHits.keydown === 0 && searchHits.input === 0,
      { value: searchField.value, hits: searchHits }
    );

    // ---------- R07: named keys, CRLF and canceled keypress ----------
    const keyHost = document.createElement('div');
    keyHost.style.cssText = 'width:340px;height:80px';
    const keyScreen = boundaryScreen('KEY-SCREEN');
    const keyInput = document.createElement('textarea');
    keyInput.className = 'cursor-input';
    keyInput.style.cssText = 'position:absolute;left:-9999px;top:0';
    keyHost.append(keyScreen, keyInput);
    document.body.appendChild(keyHost);
    const keyEvents = { keydowns: [], inputs: [] };
    keyInput.addEventListener('keydown', (e) => keyEvents.keydowns.push({ key: e.key, code: e.code, keyCode: e.keyCode }));
    keyInput.addEventListener('keypress', (e) => {
      if (e.key === 'x') e.preventDefault();
    });
    keyInput.addEventListener('input', (e) => keyEvents.inputs.push(e.data));
    await sleep(30);
    const keyId = await htermIdByText('KEY-SCREEN');
    await rpc('input', { id: keyId, data: '\x1bOP' });
    await rpc('input', { id: keyId, data: 'A\r\nB' });
    const f1 = keyEvents.keydowns.find((k) => k.key === 'F1');
    const enterCount = keyEvents.keydowns.filter((k) => k.key === 'Enter').length;
    log('R07 F1 is delivered as a named F1 key', !!f1 && f1.keyCode === 112 && f1.code === 'F1', keyEvents.keydowns);
    log(
      'R07 F1 is not replayed as Escape/O/P',
      !keyEvents.keydowns.some((k) => k.key === 'O' || k.key === 'P') && keyEvents.inputs.join('') === 'AB',
      { keydowns: keyEvents.keydowns, inputs: keyEvents.inputs }
    );
    log('R07 a single CRLF produces one Enter', enterCount === 1, keyEvents.keydowns);
    const fKeys = [];
    for (let n = 1; n <= 12; n++) {
      const before = keyEvents.keydowns.length;
      const rr = await rpc('actions', { id: keyId, actions: [{ type: 'key', key: 'f' + n }] });
      const hit = keyEvents.keydowns.slice(before).find((k) => k.key === 'F' + n);
      fKeys.push(rr.ok === true && !!hit && hit.keyCode === 111 + n);
    }
    log('R07 F1-F12 are delivered as named keys', fKeys.every(Boolean), fKeys);
    keyInput.value = '';
    const inputsBefore = keyEvents.inputs.length;
    await rpc('input', { id: keyId, data: 'xy' });
    const newInputs = keyEvents.inputs.slice(inputsBefore);
    log(
      'R07 canceled keypress does not insert text',
      keyInput.value === 'y' && newInputs.length === 1 && newInputs[0] === 'y',
      { value: keyInput.value, newInputs }
    );

    // Structured actions keep boundaries: text that looks like an escape
    // sequence is not re-parsed, and unknown keys reject the whole batch.
    const beforeActions = keyEvents.keydowns.length;
    const act = await rpc('actions', { id: keyId, actions: [{ type: 'key', key: 'f1' }, { type: 'key', key: 'up' }] });
    const actKeys = keyEvents.keydowns.slice(beforeActions).map((k) => k.key);
    log(
      'R07 structured actions preserve named keys',
      act.ok === true && actKeys.includes('F1') && actKeys.includes('ArrowUp') && !actKeys.includes('O'),
      { act, actKeys }
    );
    const beforeLiteral = keyEvents.keydowns.length;
    const beforeLiteralInputs = keyEvents.inputs.length;
    const literal = await rpc('actions', { id: keyId, actions: [{ type: 'text', text: '\x1b[A' }] });
    const literalKeys = keyEvents.keydowns.slice(beforeLiteral).map((k) => k.key);
    const literalInputs = keyEvents.inputs.slice(beforeLiteralInputs).join('');
    log(
      'R07 text actions are not re-parsed as escape sequences',
      literal.ok === true && !literalKeys.includes('ArrowUp') && literalInputs === '\x1b[A',
      { literal, literalKeys, literalInputs }
    );
    const beforeUnknown = keyEvents.keydowns.length;
    const unknown = await rpc('actions', { id: keyId, actions: [{ type: 'key', key: 'nope' }] });
    log(
      'R07 unknown key rejects the batch before dispatch',
      unknown.ok === false && /unknown key/.test(unknown.error || '') && keyEvents.keydowns.length === beforeUnknown,
      { unknown, after: keyEvents.keydowns.length }
    );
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
console.log(failed ? `\n${failed} FAILED` : '\nCANVAS/HTERM E2E PASS');
process.exit(failed ? 1 : 0);
