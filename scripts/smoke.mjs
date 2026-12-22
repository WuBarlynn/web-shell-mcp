// Smoke test: real MCP server (stdio) + fake browser extension client that
// simulates an xterm.js terminal and a minimal shell.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';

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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout waiting for ' + label);
};

// ---- fake shell + browser ----
const PROMPT = '[root@bastion ~]# ';
const shell = {
  lines: [PROMPT],
  hang: false,
  apply(data) {
    if (data === '\x03') {
      this.lines[this.lines.length - 1] += '^C';
      this.lines.push(PROMPT);
      this.hang = false;
      return;
    }
    if (data.endsWith('\r')) {
      this.lines[this.lines.length - 1] += data.slice(0, -1);
      this.exec();
      return;
    }
    this.lines[this.lines.length - 1] += data;
  },
  exec() {
    const line = this.lines[this.lines.length - 1];
    const m = /eval "\$\(printf %s '([A-Za-z0-9+/=]+)' \| base64 -d\)"; echo __WSM_([0-9a-f]{6})__\$\?$/.exec(line);
    if (!m) {
      // plain line typed by send_input
      const typed = line.startsWith(PROMPT) ? line.slice(PROMPT.length) : line;
      const out = [];
      for (const cl of typed.split('\n')) {
        if (cl.startsWith('echo ')) out.push(cl.slice(5));
        else if (cl) out.push('ran: ' + cl);
      }
      this.lines.push(...out);
      this.lines.push(PROMPT);
      return;
    }
    const cmd = Buffer.from(m[1], 'base64').toString('utf8');
    const id = m[2];
    if (cmd === 'hang') {
      this.hang = true; // never completes until Ctrl+C
      return;
    }
    let exit = 0;
    const out = [];
    if (cmd === 'fail') {
      out.push('boom');
      exit = 1;
    } else {
      for (const cl of cmd.split('\n')) {
        if (cl.startsWith('echo ')) out.push(cl.slice(5));
        else if (cl) out.push('ran: ' + cl);
      }
    }
    this.lines.push(...out);
    this.lines.push(`__WSM_${id}__${exit}`);
    this.lines.push(PROMPT);
  },
};

let fakeWs = null;
let fakeStop = false;
const fakeCfg = { port: 0, token: '' };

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
    ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token: fakeCfg.token })));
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
                key: '1:0:t1',
                url: 'https://bastion.example.com/#/terminal',
                title: 'JumpServer test session',
                cols: 80,
                rows: 24,
                mode: 'instance',
                altScreen: false,
                visible: true,
              },
            ],
          });
        } else if (m.method === 'snapshot') {
          if (m.params.key !== '1:0:t1') throw new Error('terminal frame is gone (tab closed, navigated, or iframe removed)');
          reply(true, {
            mode: 'instance',
            text: shell.lines.join('\n'),
            cols: 80,
            rows: 24,
            altScreen: false,
            cursor: { x: 0, y: Math.min(shell.lines.length - 1, 23) },
          });
        } else if (m.method === 'input') {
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
  assert(!listRes.isError && listText.includes('c1:1:0:t1') && listText.includes('JumpServer test session'), 'list_sessions returns fake session id c1:1:0:t1');

  const sid = 'c1:1:0:t1';
  const runEcho = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo hello world' } });
  const echoJson = JSON.parse(runEcho.content[0].text);
  assert(echoJson.exit_code === 0 && echoJson.output === 'hello world' && echoJson.timed_out === false, 'run_command echo -> output + exit 0');

  const runMulti = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo a\necho b' } });
  const multiJson = JSON.parse(runMulti.content[0].text);
  assert(multiJson.exit_code === 0 && multiJson.output === 'a\nb', 'run_command multi-line command');

  const runFail = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'fail' } });
  const failJson = JSON.parse(runFail.content[0].text);
  assert(failJson.exit_code === 1 && failJson.output === 'boom', 'run_command propagates non-zero exit code');

  const runNoNewline = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo z' } });
  assert(JSON.parse(runNoNewline.content[0].text).output === 'z', 'run_command works after several commands');

  const runHang = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'hang', timeout_ms: 800 } });
  assert(runHang.isError === true && /Timed out after 800ms/.test(runHang.content[0].text), 'run_command timeout sends Ctrl+C and reports');

  const runAfter = await client.callTool({ name: 'run_command', arguments: { session: sid, command: 'echo after' } });
  const afterJson = JSON.parse(runAfter.content[0].text);
  assert(afterJson.exit_code === 0 && afterJson.output === 'after', 'session usable after timeout');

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

  const badSession = await client.callTool({ name: 'read_screen', arguments: { session: 'c1:9:9:t9' } });
  assert(badSession.isError === true && /terminal frame is gone/.test(badSession.content[0].text), 'unknown terminal error is surfaced');

  // ---- multiple MCP clients: second instance attaches as proxy ----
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
    assert(!list2.isError && list2.content[0].text.includes('c1:1:0:t1'), 'second client list_sessions works through proxy');
    const run2 = await client2.callTool({ name: 'run_command', arguments: { session: 'c1:1:0:t1', command: 'echo via-proxy' } });
    assert(JSON.parse(run2.content[0].text).output === 'via-proxy', 'second client run_command works through proxy');

    // owner exits -> proxy promotes itself to primary and keeps serving
    await client.close();
    const promoted = await waitFor(async () => {
      try {
        const r = await client2.callTool({ name: 'list_sessions', arguments: {} });
        return !r.isError && r.content[0].text.includes('JumpServer test session') ? r : null;
      } catch {
        return null;
      }
    }, 9000, 'proxy promotion after owner exit');
    assert(!promoted.isError, 'proxy promotes to primary after owner exits');
    const list3 = await client2.callTool({ name: 'list_sessions', arguments: {} });
    const sid3 = /(c\d+:\d+:\d+:t\d+)/.exec(list3.content[0].text)[1];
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
