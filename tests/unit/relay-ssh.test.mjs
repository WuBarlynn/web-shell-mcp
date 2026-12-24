import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
import { TerminalRelay, pickSession } from '../../packages/mcp-server/dist/relay/server.js';

const { Client } = ssh2;
const TOKEN = 'abcdef0123456789abcdef0123456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sessionInfo(overrides = {}) {
  return {
    session: 's_test',
    title: 'Bastion',
    url: 'https://example.test/',
    cols: 40,
    rows: 6,
    mode: 'instance',
    altScreen: false,
    screen: 'normal',
    visible: true,
    confirmed: true,
    browser: 1,
    warnings: [],
    ...overrides,
  };
}

function mockBridge() {
  const inputs = [];
  const execCommands = [];
  return {
    inputs,
    execCommands,
    bridge: {
      async listSessions() {
        return [sessionInfo()];
      },
      async requestSession(_session, method) {
        assert.equal(method, 'snapshot');
        return {
          mode: 'instance',
          lines: [
            { text: 'mirror-line-1', wrapped: false },
            { text: 'mirror-line-2', wrapped: false },
          ],
          rows: 6,
          cols: 40,
          cursor: { x: 3, y: 2 },
        };
      },
      async sendInput(_session, data) {
        inputs.push(data);
        return { ok: true };
      },
      async runRelayCommand(_session, command) {
        execCommands.push(command);
        return { ok: true, exit_code: 0, output: 'cpu  1 2 3\nMemTotal: 1646320 kB' };
      },
    },
  };
}

async function startRelay(bridge) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-relay-'));
  const relay = new TerminalRelay({
    port: 0,
    token: TOKEN,
    hostKeyPath: path.join(dir, 'relay_host_key'),
    bridge,
  });
  const info = await relay.start();
  return { relay, info, dir };
}

function connect(port, options = {}) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    conn.on('ready', () => resolve(conn));
    conn.on('error', reject);
    conn.connect({
      host: '127.0.0.1',
      port,
      username: options.username || 'relay',
      password: options.password || TOKEN,
      readyTimeout: 5000,
    });
  });
}

function openShell(conn) {
  return new Promise((resolve, reject) => {
    conn.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (err, stream) => (err ? reject(err) : resolve(stream)));
  });
}

async function waitUntil(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(40);
  }
  throw new Error('timeout waiting for ' + label);
}

test('the relay mirrors the web viewport and forwards keystrokes', async (t) => {
  const { bridge, inputs } = mockBridge();
  const { relay, info, dir } = await startRelay(bridge);
  t.after(() => {
    relay.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(info.enabled, true);
  assert.ok(info.port > 0, 'the relay reports the bound port');
  assert.equal(fs.statSync(path.join(dir, 'relay_host_key')).mode & 0o777, 0o600, 'host key is owner-only');

  const conn = await connect(info.port);
  const stream = await openShell(conn);
  let out = '';
  stream.on('data', (d) => {
    out += d.toString();
  });
  stream.stderr.on('data', (d) => {
    out += d.toString();
  });

  await waitUntil(() => out.includes('mirror-line-1') && out.includes('mirror-line-2'), 5000, 'mirrored rows');
  assert.match(out, /\x1b\[\?1049h/, 'the relay uses the alternate screen');
  assert.match(out, /\x1b\[3;4H/, 'the web cursor position is reproduced');

  // A window-change request carries wantReply=false, so ssh2 passes no accept
  // callback. Calling it unconditionally used to throw and kill the connection
  // right after W Term connected.
  stream.setWindow(40, 120, 0, 0);
  await sleep(100);
  assert.equal(relay.info().clients, 1, 'window-change keeps the SSH connection alive');

  stream.write('echo hi\r');
  await waitUntil(() => inputs.join('') === 'echo hi\r', 5000, 'forwarded keystrokes');
  assert.equal(relay.info().clients, 1, 'the relay counts the connected client');

  conn.end();
  await waitUntil(() => relay.info().clients === 0, 3000, 'client removed on disconnect');
});

test('exec channels run through the web terminal and keep the shell alive', async (t) => {
  const { bridge, inputs, execCommands } = mockBridge();
  const { relay, info, dir } = await startRelay(bridge);
  t.after(() => {
    relay.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const conn = await connect(info.port);
  const shell = await openShell(conn);
  let out = '';
  shell.on('data', (d) => {
    out += d.toString();
  });
  await waitUntil(() => out.includes('mirror-line-1'), 5000, 'mirror before exec');

  // W Term opens an exec channel for host monitoring right after connecting;
  // it must get real output and an exit status or it drops the whole connection.
  const exec = await new Promise((resolve) => {
    conn.exec("sh -c 'head -1 /proc/stat'", (err, stream) => {
      if (err) return resolve({ err: String(err.message || err) });
      let stdout = '';
      let code = null;
      stream.on('data', (d) => {
        stdout += d.toString();
      });
      stream.on('exit', (c) => {
        code = c;
      });
      stream.on('close', () => resolve({ stdout, code }));
    });
  });
  assert.ok(!exec.err, 'exec is accepted', exec.err);
  assert.match(exec.stdout, /MemTotal: 1646320 kB/);
  assert.equal(exec.code, 0, 'exec reports the command exit status');
  assert.deepEqual(execCommands, ["sh -c 'head -1 /proc/stat'"], 'the command runs through the bridge');

  shell.write('echo still-here\r');
  await waitUntil(() => inputs.join('') === 'echo still-here\r', 5000, 'the interactive shell survives an exec');
  assert.equal(relay.info().clients, 1, 'the SSH connection stays open');
  conn.end();
});

test('a wrong password is rejected and an unknown session id is reported', async (t) => {
  const { bridge } = mockBridge();
  const { relay, info, dir } = await startRelay(bridge);
  t.after(() => {
    relay.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await assert.rejects(connect(info.port, { password: 'wrong-token-wrong-token' }), /authentication/i);

  const conn = await connect(info.port, { username: 's_missing' });
  const stream = await openShell(conn);
  let out = '';
  stream.on('data', (d) => {
    out += d.toString();
  });
  stream.stderr.on('data', (d) => {
    out += d.toString();
  });
  await waitUntil(() => /不在当前列表/.test(out), 5000, 'unknown session message');
  conn.end();
});

test('the username may name a specific session', () => {
  const sessions = [sessionInfo({ session: 's_a', confirmed: false }), sessionInfo({ session: 's_b', confirmed: true })];
  assert.equal(pickSession('s_a', sessions).session, 's_a');
  // A plain username prefers a confirmed terminal.
  assert.equal(pickSession('relay', sessions).session, 's_b');
  assert.throws(() => pickSession('relay', []), /没有可用的终端会话/);
});
