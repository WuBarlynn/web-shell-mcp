// R04: one write lease per terminal, read-only proxy forwarding, and only an
// explicit read_screen verification clears the uncertain state.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import WebSocket from 'ws';
import { Bridge } from '../../packages/mcp-server/dist/bridge.js';

const TOKEN = 'b2c3d4e5'.repeat(6);

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

const waitFor = async (fn, ms, label) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for ' + label);
};

function openClient(url, hello, onRequest) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let welcomed = false;
    ws.on('error', (e) => {
      if (!welcomed) reject(e);
    });
    ws.on('open', () => ws.send(JSON.stringify(hello)));
    ws.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === 'welcome') {
        welcomed = true;
        resolve(ws);
        return;
      }
      if (m.type === 'req' && onRequest) onRequest(ws, m);
    });
  });
}

function reply(ws, m, ok, result, error) {
  ws.send(JSON.stringify({ type: 'res', id: m.id, ok, result, error }));
}

async function setup(confirmed = true) {
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const bridge = new Bridge(port, TOKEN);
  assert.equal(await bridge.start(), 'primary');
  const state = { inputRequests: [], actionRequests: [], holdFirst: null, holdSnapshot: null, heldSnapshot: null, partial: false };
  const browser = await openClient(url, { type: 'hello', token: TOKEN, proto: 2 }, (ws, m) => {
    if (m.method === 'list') {
      reply(ws, m, true, {
        partial: state.partial ? 1 : 0,
        sessions: [
          {
            key: '1:0:doc-a:t1',
            url: 'https://bastion.example.com/term',
            title: 'Write lease session',
            cols: 80,
            rows: 24,
            mode: 'instance',
            altScreen: false,
            screen: 'normal',
            visible: true,
            confirmed,
          },
        ],
      });
      return;
    }
    if (m.method === 'snapshot') {
      if (state.holdSnapshot) {
        state.heldSnapshot = { ws, m };
        return;
      }
      reply(ws, m, true, { mode: 'instance', text: '$ ', cols: 80, rows: 24, altScreen: false, screen: 'normal', lines: [] });
      return;
    }
    if (m.method === 'input') {
      const data = String(m.params?.data ?? '');
      state.inputRequests.push(data);
      if (data === 'first' && state.holdFirst) {
        state.holdFirst = { ws, m };
        return;
      }
      if (data === 'blip') {
        reply(ws, m, false, undefined, 'network blip while writing');
        return;
      }
      reply(ws, m, true, { ok: true, mode: 'core' });
      return;
    }
    if (m.method === 'actions') {
      state.actionRequests.push(m.params?.actions);
      reply(ws, m, true, { ok: true, mode: 'actions' });
      return;
    }
    reply(ws, m, true, {});
  });
  await waitFor(() => bridge.clientCount === 1, 2000, 'browser registration');
  const sessions = await bridge.listSessions();
  assert.equal(sessions.length, 1);
  return { bridge, browser, state, sid: sessions[0].session };
}

function closeAll(ctx) {
  try {
    ctx.browser?.close();
  } catch {}
  try {
    ctx.bridge?.close();
  } catch {}
}

test('R04: direct input holds the write lease; a second writer is busy', async () => {
  const ctx = await setup();
  try {
    ctx.state.holdFirst = {};
    const p1 = ctx.bridge.sendInput(ctx.sid, 'first');
    await waitFor(() => ctx.state.holdFirst && ctx.state.holdFirst.m, 2000, 'first input request');
    await assert.rejects(ctx.bridge.sendInput(ctx.sid, 'second'), /SESSION_BUSY/);
    assert.deepEqual(ctx.state.inputRequests, ['first']);
    const held = ctx.state.holdFirst;
    ctx.state.holdFirst = null;
    reply(held.ws, held.m, true, { ok: true, mode: 'core' });
    await p1;
    const p3 = ctx.bridge.sendInput(ctx.sid, 'third');
    await p3;
    assert.deepEqual(ctx.state.inputRequests, ['first', 'third']);
  } finally {
    closeAll(ctx);
  }
});

test('R04: commands and direct input exclude each other in both directions', async () => {
  const ctx = await setup();
  try {
    const cmd = ctx.bridge.runCommand(ctx.sid, { command: 'hang', timeoutMs: 400 });
    await assert.rejects(ctx.bridge.sendInput(ctx.sid, 'during-command'), /SESSION_BUSY/);
    const result = await cmd;
    assert.equal(result.timed_out, true);
    // The timed-out command leaves the terminal uncertain.
    await assert.rejects(ctx.bridge.sendInput(ctx.sid, 'after-timeout'), /RUN_UNCERTAIN/);

    // A passive snapshot (wait_for / diagnostics path) must not clear it.
    await ctx.bridge.requestSession(ctx.sid, 'snapshot', { scrollback: false }, 1000, false);
    await assert.rejects(ctx.bridge.sendInput(ctx.sid, 'still-uncertain'), /RUN_UNCERTAIN/);

    // Only an explicit read_screen verification does.
    await ctx.bridge.requestSession(ctx.sid, 'snapshot', { scrollback: false }, 1000, true);
    await ctx.bridge.sendInput(ctx.sid, 'verified-ok');

    // Input lease blocks a command.
    ctx.state.holdFirst = {};
    const held = ctx.bridge.sendInput(ctx.sid, 'first');
    await waitFor(() => ctx.state.holdFirst && ctx.state.holdFirst.m, 2000, 'held input');
    await assert.rejects(ctx.bridge.runCommand(ctx.sid, { command: 'echo x', timeoutMs: 500 }), /SESSION_BUSY/);
    const h = ctx.state.holdFirst;
    ctx.state.holdFirst = null;
    reply(h.ws, h.m, true, { ok: true, mode: 'core' });
    await held;
  } finally {
    closeAll(ctx);
  }
});

test('R04: an unconfirmed direct-input failure freezes the target until read_screen', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(ctx.bridge.sendInput(ctx.sid, 'blip'), /network blip/);
    await assert.rejects(ctx.bridge.sendInput(ctx.sid, 'after-blip'), /RUN_UNCERTAIN/);
    await ctx.bridge.requestSession(ctx.sid, 'snapshot', { scrollback: false }, 1000, true);
    await ctx.bridge.sendInput(ctx.sid, 'after-verify');
  } finally {
    closeAll(ctx);
  }
});

test('R07: structured actions reach the browser unchanged', async () => {
  const ctx = await setup();
  try {
    const actions = [
      { type: 'text', text: '\x1b[A' },
      { type: 'key', key: 'f1' },
      { type: 'text', text: ':q' },
    ];
    const r = await ctx.bridge.sendInputActions(ctx.sid, actions);
    assert.equal(r.mode, 'actions');
    assert.deepEqual(ctx.state.actionRequests, [actions]);
  } finally {
    closeAll(ctx);
  }
});

test('R10: only the socket a request was written to may answer it', async () => {
  const ctx = await setup();
  let other;
  try {
    const url = `ws://127.0.0.1:${ctx.bridge.port}`;
    other = await openClient(url, { type: 'hello', token: TOKEN, proto: 2 });
    ctx.state.holdSnapshot = true;
    const pending = ctx.bridge.requestSession(ctx.sid, 'snapshot', { scrollback: false }, 500, false);
    await waitFor(() => ctx.state.heldSnapshot, 2000, 'held snapshot');
    const id = ctx.state.heldSnapshot.m.id;
    // The second browser guesses the request id and answers with fake content.
    other.send(JSON.stringify({ type: 'res', id, ok: true, result: { text: 'FAKE-FROM-OTHER-SOCKET' } }));
    await new Promise((r) => setTimeout(r, 80));
    const held = ctx.state.heldSnapshot;
    reply(held.ws, held.m, true, { mode: 'instance', text: 'REAL', cols: 80, rows: 24, altScreen: false, screen: 'normal', lines: [] });
    const result = await pending;
    assert.equal(result.text, 'REAL');
  } finally {
    try {
      other?.close();
    } catch {}
    closeAll(ctx);
  }
});

test('R10: a partial listing is reported instead of looking empty', async () => {
  const ctx = await setup();
  try {
    ctx.state.partial = true;
    const sessions = await ctx.bridge.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(ctx.bridge.lastListPartial, true);
    ctx.state.partial = false;
    await ctx.bridge.listSessions();
    assert.equal(ctx.bridge.lastListPartial, false);
  } finally {
    closeAll(ctx);
  }
});

test('R05: run_command requires confirmation and accepts the browser confirm message', async () => {
  const ctx = await setup(false);
  try {
    await assert.rejects(ctx.bridge.runCommand(ctx.sid, { command: 'echo x', timeoutMs: 300 }), /SHELL_UNCONFIRMED/);
    // The owner accepts an unsolicited confirmation from an authenticated
    // browser; it is scoped to the full target key.
    ctx.browser.send(JSON.stringify({ type: 'confirm', key: '1:0:doc-a:t1' }));
    await new Promise((r) => setTimeout(r, 80));
    const result = await ctx.bridge.runCommand(ctx.sid, { command: 'hang', timeoutMs: 300 });
    assert.equal(result.timed_out, true);
    assert.notEqual(result.error_code, 'SHELL_UNCONFIRMED');
  } finally {
    closeAll(ctx);
  }
});

test('R04: proxy requestSession cannot be used as a raw write path', async () => {
  const ctx = await setup();
  let peer;
  try {
    const url = `ws://127.0.0.1:${ctx.bridge.port}`;
    peer = await openClient(url, { type: 'hello', token: TOKEN, role: 'peer', proto: 2 });
    const res = await new Promise((resolve, reject) => {
      peer.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.type === 'fwd-res') resolve(m);
      });
      peer.send(JSON.stringify({ type: 'fwd', id: 'p1', method: 'requestSession', params: { session: ctx.sid, method: 'input', params: { data: 'raw' } } }));
      setTimeout(() => reject(new Error('no fwd-res')), 3000);
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /PROXY_READ_ONLY/);
    assert.deepEqual(ctx.state.inputRequests, []);
  } finally {
    try {
      peer?.close();
    } catch {}
    closeAll(ctx);
  }
});
