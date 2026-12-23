// Smoke test: real MCP server (stdio) + fake browser extension client that
// simulates an xterm.js terminal (40 columns, soft-wrap metadata) and a minimal
// POSIX shell that decodes the real run_command wrapper.
//
// Also covers the owner-side guarantees: opaque session handles, one writer per
// terminal across processes (R4), RUN_UNCERTAIN gating after an unconfirmed run,
// and document-replacement invalidation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';
import { parsePosixCommand } from '../packages/mcp-server/dist/command/profiles/posix.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = path.join(root, 'packages/mcp-server/dist/index.js');
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-smoke-'));
const cfgFile = path.join(tmpHome, '.web-shell-mcp/config.json');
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
fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
fs.writeFileSync(cfgFile, JSON.stringify({ port: testPort, token: testToken }));

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
  console.log('ok -', msg);
}
const waitFor = async (fn, ms, label) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timeout waiting for ' + label);
};

// ---- fake shell + browser ----
const PROMPT = '[root@bastion ~]# ';
// Narrow enough that result records (39-43 chars) wrap onto a second row.
const COLS = 40;
const ROWS = 24;
let fakeDocId = 'doc1';
const shell = {
  logical: [PROMPT],
  cur: '',
  hang: false,
  interrupts: 0,
  physical() {
    const rows = [];
    for (const line of this.logical.concat([PROMPT + this.cur])) {
      if (line === '') {
        rows.push({ text: '', wrapped: false });
        continue;
      }
      for (let i = 0; i < line.length; i += COLS) rows.push({ text: line.slice(i, i + COLS), wrapped: i > 0 });
    }
    return rows;
  },
  execute(typed) {
    const parsed = parsePosixCommand(typed);
    if (!parsed) {
      const plain = typed.trim();
      if (!plain) return;
      if (plain.startsWith('echo ')) this.logical.push(plain.slice(5));
      else this.logical.push('ran: ' + plain);
      return;
    }
    const { id, command } = parsed;
    this.logical.push(`WSM:${id}:B!`);
    if (command === 'hang') {
      this.hang = true;
      return;
    }
    let exit = 0;
    const out = [];
    for (const line of command.split('\n')) {
      if (line.startsWith('echo ')) out.push(line.slice(5));
      else if (line.startsWith('printf ')) out.push(line.slice(7));
      else if (line === 'fail') {
        out.push('boom');
        exit = 1;
      } else if (/^exit \d+$/.test(line)) exit = Number(line.split(' ')[1]);
      else if (/^\(exit \d+\)$/.test(line)) exit = Number(line.slice(6, -1));
      else if (line.trim()) out.push('ran: ' + line);
    }
    this.logical.push(...out);
    this.logical.push(`WSM:${id}:E:${exit}!`);
  },
  apply(data) {
    if (data === '\x03') {
      this.interrupts++;
      if (this.hang) {
        this.hang = false;
        this.logical.push(PROMPT + this.cur + '^C');
        this.cur = '';
      }
      return;
    }
    for (const ch of data) {
      if (ch === '\r' || ch === '\n') {
        this.logical.push(PROMPT + this.cur);
        const typed = this.cur;
        this.cur = '';
        this.execute(typed);
      } else if (ch === '\x03') {
        this.interrupts++;
        this.hang = false;
        this.logical.push(PROMPT + this.cur + '^C');
        this.cur = '';
      } else if (ch === '\x7f') {
        this.cur = this.cur.slice(0, -1);
      } else {
        this.cur += ch;
      }
    }
  },
  snapshot(scrollback) {
    const rows = this.physical();
    const shown = scrollback ? rows : rows.slice(-ROWS);
    const logical = [];
    for (const row of shown) {
      if (row.wrapped === true && logical.length) logical[logical.length - 1] += row.text;
      else logical.push(row.text);
    }
    while (logical.length && !logical[logical.length - 1].trim()) logical.pop();
    return {
      mode: 'instance',
      text: logical.join('\n'),
      lines: shown,
      cols: COLS,
      rows: ROWS,
      altScreen: false,
      cursor: null,
    };
  },
};

let fakeWs = null;
let fakeStop = false;
const fakeCfg = { port: 0, token: '', proto: 2 };

function connectFakeBrowser() {
  return new Promise((resolve, reject) => {
    let welcomed = false;
    const ws = new WebSocket(`ws://127.0.0.1:${fakeCfg.port}`);
    fakeWs = ws;
    ws.on('error', (e) => {
      if (!welcomed) reject(e);
    });
    ws.on('close', () => {
      if (!fakeStop) setTimeout(() => connectFakeBrowser().catch(() => {}), 250);
    });
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token: fakeCfg.token, proto: fakeCfg.proto })));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'welcome') {
        if (!welcomed) {
          welcomed = true;
          resolve();
        }
        return;
      }
      if (m.type !== 'req') return;
      const reply = (ok, result, error) => ws.send(JSON.stringify({ type: 'res', id: m.id, ok, result, error }));
      try {
        if (m.method === 'list') {
          reply(true, {
            sessions: [
              {
                key: `1:0:${fakeDocId}:t1`,
                url: 'https://bastion.example.com/#/terminal',
                title: 'JumpServer test session',
                cols: COLS,
                rows: ROWS,
                mode: 'instance',
                altScreen: false,
                visible: true,
                confirmed: true,
              },
            ],
          });
        } else if (m.method === 'snapshot') {
          if (m.params.key !== `1:0:${fakeDocId}:t1`) throw new Error('the document was reloaded or replaced — call list_sessions again');
          reply(true, shell.snapshot(!!m.params.scrollback));
        } else if (m.method === 'input') {
          if (m.params.key !== `1:0:${fakeDocId}:t1`) throw new Error('the document was reloaded or replaced — call list_sessions again');
          shell.apply(String(m.params.data));
          reply(true, { ok: true, mode: 'core' });
        } else {
          reply(false, undefined, 'unknown method');
        }
      } catch (e) {
        reply(false, undefined, String(e));
      }
    });
  });
}

const sessionFromList = (text) => {
  const m = /^(s_[A-Za-z0-9_-]+)$/m.exec(text);
  return m ? m[1] : null;
};
const call = async (client, name, args) => (await client.callTool({ name, arguments: args })).content[0].text;

// ---- run ----
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
  env: { ...process.env, HOME: tmpHome },
  stderr: 'pipe',
});
const client = new Client({ name: 'smoke', version: '0.0.0' });
await client.connect(transport);

try {
  const { port, token } = await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    } catch {
      return null;
    }
  }, 5000, 'server config file');
  assert(port === testPort && token === testToken, 'server picked up pre-seeded config (random port ' + testPort + ')');

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert(
    JSON.stringify(names) === JSON.stringify(['list_sessions', 'read_screen', 'run_command', 'send_input', 'wait_for']),
    'tools exposed: ' + names.join(', ')
  );

  const noBrowser = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert(noBrowser.isError === true && /No browser is connected/.test(noBrowser.content[0].text), 'list_sessions reports missing browser');

  fakeCfg.port = port;
  fakeCfg.token = token;
  await connectFakeBrowser();
  const listRes = await client.callTool({ name: 'list_sessions', arguments: {} });
  const listText = listRes.content[0].text;
  assert(!listRes.isError && listText.includes('JumpServer test session'), 'list_sessions returns the fake session');
  const sid = sessionFromList(listText);
  assert(!!sid && /^s_[A-Za-z0-9_-]+$/.test(sid) && !sid.includes(':'), 'session ids are opaque handles (' + sid + ')');

  const listAgain = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert(sessionFromList(listAgain.content[0].text) === sid, 're-listing the same terminal returns the same handle');

  const legacy = await client.callTool({ name: 'read_screen', arguments: { session: 'c1:1:0:t1' } });
  assert(legacy.isError === true && /STALE_SESSION/.test(legacy.content[0].text), 'legacy/unknown id formats are rejected with STALE_SESSION');

  const runEcho = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo hello world' } });
  const echoJson = JSON.parse(runEcho.content[0].text);
  assert(
    echoJson.exit_code === 0 && echoJson.output === 'hello world' && echoJson.timed_out === false,
    'run_command echo -> output + exit 0 (records wrapped at 40 columns)'
  );
  assert(echoJson.ok === true && echoJson.delivery === 'dispatched' && /^[0-9a-f]{32}$/.test(echoJson.run_id), 'run_command returns run_id/delivery');

  const runMulti = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo a\necho b' } });
  const multiJson = JSON.parse(runMulti.content[0].text);
  assert(multiJson.exit_code === 0 && multiJson.output === 'a\nb', 'run_command multi-line command');

  const runFail = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'fail' } });
  const failJson = JSON.parse(runFail.content[0].text);
  assert(failJson.exit_code === 1 && failJson.output === 'boom', 'run_command propagates non-zero exit code');

  const runCode = await client.callTool({ name: 'run_command', arguments: { session: sid, command: '(exit 123)' } });
  const codeJson = JSON.parse(runCode.content[0].text);
  assert(codeJson.exit_code === 123 && codeJson.output === '', 'run_command reports a split 3-digit exit code (R2)');

  const longText = 'L'.repeat(120);
  const runLong = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo ' + longText } });
  const longJson = JSON.parse(runLong.content[0].text);
  assert(longJson.exit_code === 0 && longJson.output === longText, 'run_command rejoins soft-wrapped output rows');

  const runNoNewline = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo z' } });
  assert(JSON.parse(runNoNewline.content[0].text).output === 'z', 'run_command works after several commands');

  // Default timeout policy: report only, no Ctrl+C.
  const runHangReport = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'hang', timeout_ms: 800 } });
  const hangReport = JSON.parse(runHangReport.content[0].text);
  assert(
    runHangReport.isError === true && hangReport.timed_out === true && hangReport.interrupted === false && shell.interrupts === 0,
    'timeout with on_timeout=report does not send Ctrl+C'
  );
  assert(hangReport.output_source === 'screen_tail' && hangReport.delivery === 'dispatched', 'timeout reports delivery + screen tail');

  // An unconfirmed run blocks new writes until the screen has been read.
  const blocked = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo blocked' } });
  assert(blocked.isError === true && /RUN_UNCERTAIN/.test(blocked.content[0].text), 'unconfirmed run blocks the next run with RUN_UNCERTAIN');
  const blockedType = await client.callTool({ name: 'send_input', arguments: { session: sid, text: 'abc' } });
  assert(blockedType.isError === true && /RUN_UNCERTAIN/.test(blockedType.content[0].text), 'unconfirmed run blocks plain input');

  const ctrlC = await client.callTool({ name: 'send_input', arguments: { session: sid, keys: ['ctrl+c'] } });
  assert(!ctrlC.isError && shell.interrupts === 1, 'Ctrl+C is still allowed while the result is unconfirmed');
  const verified = await client.callTool({ name: 'read_screen', arguments: { session: sid } });
  assert(!verified.isError, 'read_screen verifies the session');
  const afterUncertain = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo after' } });
  const afterJson = JSON.parse(afterUncertain.content[0].text);
  assert(afterJson.exit_code === 0 && afterJson.output === 'after', 'session usable after the screen was verified');

  const runHangInterrupt = await client.callTool({
    name: 'run_command',
    arguments: { session: sid, command: 'hang', timeout_ms: 800, on_timeout: 'interrupt' },
  });
  const hangInterrupt = JSON.parse(runHangInterrupt.content[0].text);
  assert(
    runHangInterrupt.isError === true && hangInterrupt.timed_out === true && hangInterrupt.interrupted === true && shell.interrupts === 2,
    'on_timeout=interrupt sends exactly one Ctrl+C'
  );
  await client.callTool({ name: 'read_screen', arguments: { session: sid } });
  const runAfterInterrupt = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo recovered' } });
  assert(JSON.parse(runAfterInterrupt.content[0].text).output === 'recovered', 'session usable after interrupt');

  const sendRes = await client.callTool({ name: 'send_input', arguments: { session: sid, text: 'echo typed', keys: ['enter'] } });
  assert(!sendRes.isError && /Sent 11 char/.test(sendRes.content[0].text), 'send_input types text and Enter');

  const waitRes = await client.callTool({ name: 'wait_for', arguments: { session: sid, pattern: '^typed$', timeout_ms: 2000 } });
  const waitJson = JSON.parse(waitRes.content[0].text);
  assert(waitJson.matched === true && waitJson.line === 'typed', 'wait_for matches line produced by send_input');

  const waitMiss = await client.callTool({ name: 'wait_for', arguments: { session: sid, pattern: 'NO_SUCH_PATTERN_XYZ', timeout_ms: 400 } });
  assert(JSON.parse(waitMiss.content[0].text).timed_out === true, 'wait_for times out cleanly');

  const screen = await client.callTool({ name: 'read_screen', arguments: { session: sid } });
  assert(!screen.isError && screen.content[0].text.includes('alt_screen=false') && screen.content[0].text.includes(PROMPT.trim()), 'read_screen returns screen text and metadata');

  const badKey = await client.callTool({ name: 'send_input', arguments: { session: sid, keys: ['nope'] } });
  assert(badKey.isError === true && /unknown key/.test(badKey.content[0].text), 'send_input rejects unknown key names');

  const inheritedKey = await client.callTool({ name: 'send_input', arguments: { session: sid, keys: ['constructor'] } });
  assert(inheritedKey.isError === true && /unknown key/.test(inheritedKey.content[0].text), 'send_input rejects inherited Object names as keys');

  // ---- document replacement invalidates old handles ----
  fakeDocId = 'doc2';
  const relisted = await client.callTool({ name: 'list_sessions', arguments: {} });
  const sid2 = sessionFromList(relisted.content[0].text);
  assert(!!sid2 && sid2 !== sid, 'a reloaded document yields a new handle');
  const staleRead = await client.callTool({ name: 'read_screen', arguments: { session: sid } });
  assert(staleRead.isError === true && /STALE_SESSION/.test(staleRead.content[0].text), 'the old handle is rejected after the document changed');
  const newRead = await client.callTool({ name: 'read_screen', arguments: { session: sid2 } });
  assert(!newRead.isError, 'the new handle reads the same terminal');

  // ---- R4: one writer per terminal across MCP processes ----
  const transport2 = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: { ...process.env, HOME: tmpHome },
    stderr: 'pipe',
  });
  const client2 = new Client({ name: 'smoke-proxy', version: '0.0.0' });
  await client2.connect(transport2);
  try {
    const { tools: tools2 } = await client2.listTools();
    assert(tools2.length === 5, 'second MCP client exposes all 5 tools via proxy');

    const list2 = await client2.callTool({ name: 'list_sessions', arguments: {} });
    const sidProxy = sessionFromList(list2.content[0].text);
    assert(sidProxy === sid2, 'the proxy sees the same opaque handle as the owner');

    const firstRun = client.callTool({ name: 'run_command', arguments: { session: sid2, command: 'hang', timeout_ms: 1500 } });
    await waitFor(() => shell.hang === true, 4000, 'first run dispatched');
    const secondRun = await client2.callTool({ name: 'run_command', arguments: { session: sid2, command: 'echo other' } });
    assert(secondRun.isError === true && /SESSION_BUSY/.test(secondRun.content[0].text), 'a second process cannot run a command in the busy session');
    const secondInput = await client2.callTool({ name: 'send_input', arguments: { session: sid2, text: 'x' } });
    assert(secondInput.isError === true && /SESSION_BUSY/.test(secondInput.content[0].text), 'a second process cannot inject input into the busy session');
    const readWhileBusy = await client2.callTool({ name: 'read_screen', arguments: { session: sid2 } });
    assert(!readWhileBusy.isError, 'reading the screen is allowed while another process runs a command');

    const firstJson = JSON.parse((await firstRun).content[0].text);
    assert(firstJson.timed_out === true && firstJson.interrupted === false, 'the first run times out with report policy');

    await client2.callTool({ name: 'send_input', arguments: { session: sid2, keys: ['ctrl+c'] } });
    await client2.callTool({ name: 'read_screen', arguments: { session: sid2 } });
    const run2 = await client2.callTool({ name: 'run_command', arguments: { session: sid2, command: 'echo via-proxy' } });
    assert(JSON.parse(run2.content[0].text).output === 'via-proxy', 'the proxy runs commands once the session is verified');

    // owner exits -> proxy promotes itself to primary and keeps serving
    await client.close();
    const promoted = await waitFor(async () => {
      try {
        const r = await client2.callTool({ name: 'list_sessions', arguments: {} });
        return !r.isError && r.content[0].text.includes('JumpServer test session') ? r : null;
      } catch {
        return null;
      }
    }, 12000, 'proxy promotion after owner exit');
    assert(!promoted.isError, 'proxy promotes to primary after owner exits');
    const list3 = await client2.callTool({ name: 'list_sessions', arguments: {} });
    const sid3 = sessionFromList(list3.content[0].text);
    assert(!!sid3, 'the promoted instance issues session handles');
    const run3 = await client2.callTool({ name: 'run_command', arguments: { session: sid3, command: 'echo promoted' } });
    assert(JSON.parse(run3.content[0].text).output === 'promoted', 'promoted instance drives the reconnected browser');
  } finally {
    try {
      await client2.close();
    } catch {}
  }

  console.log('\nSMOKE PASS');
} finally {
  fakeStop = true;
  try {
    fakeWs?.close();
  } catch {}
  try {
    await client.close();
  } catch {}
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
