// Role separation on the loopback bridge: browsers answer requests, proxy peers
// forward tool calls, and neither can act as the other.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import WebSocket from 'ws';
import { Bridge } from '../../packages/mcp-server/dist/bridge.js';

const TOKEN = 'a1b2c3d4'.repeat(6);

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

const waitFor = async (fn, ms, label) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timeout waiting for ' + label);
};

test('browser and peer roles are separated on the bridge', async () => {
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  const bridge = new Bridge(port, TOKEN);
  assert.equal(await bridge.start(), 'primary');

  const browser = await openClient(url, { type: 'hello', token: TOKEN, proto: 2 }, (ws, m) => {
    const reply = (ok, result, error) => ws.send(JSON.stringify({ type: 'res', id: m.id, ok, result, error }));
    if (m.method === 'list') {
      reply(true, {
        sessions: [
          {
            key: '1:0:doc-a:t1',
            url: 'https://bastion.example.com/term/session?token=secret#pane',
            title: 'Test session',
            cols: 80,
            rows: 24,
            mode: 'instance',
            altScreen: false,
            visible: true,
          },
        ],
      });
    } else {
      reply(true, {});
    }
  });

  let peer;
  try {
    await waitFor(() => bridge.clientCount === 1, 2000, 'browser registration');
    const sessions = await bridge.listSessions();
    assert.equal(sessions.length, 1);
    assert.match(sessions[0].session, /^s_[A-Za-z0-9_-]+$/);
    assert.equal(sessions[0].url, 'https://bastion.example.com/term/session', 'url is redacted');
    const sid = sessions[0].session;

    peer = await openClient(url, { type: 'hello', token: TOKEN, role: 'peer', proto: 2 });

    // A peer can forward tool calls and sees the same opaque handle.
    const fwdReply = new Promise((resolve, reject) => {
      peer.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.type !== 'fwd-res') return;
        resolve(m);
      });
      setTimeout(() => reject(new Error('no fwd-res')), 3000);
    });
    peer.send(JSON.stringify({ type: 'fwd', id: 'f1', method: 'listSessions', params: {} }));
    const fwd = await fwdReply;
    assert.equal(fwd.ok, true, JSON.stringify(fwd));
    assert.equal(fwd.result.sessions[0].session, sid);

    // A browser socket must not be able to forward tool calls.
    const closed = new Promise((resolve) => browser.on('close', (code) => resolve(code)));
    browser.send(JSON.stringify({ type: 'fwd', id: 'f2', method: 'listSessions', params: {} }));
    assert.equal(await closed, 4003, 'role mismatch closes the browser socket');

    // A peer answering a request must not be treated as a browser response.
    peer.send(JSON.stringify({ type: 'res', id: '999', ok: true, result: { sessions: [] } }));
    const again = await new Promise((resolve, reject) => {
      peer.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.type === 'fwd-res' && m.id === 'f2') resolve(m);
      });
      peer.send(JSON.stringify({ type: 'fwd', id: 'f2', method: 'listSessions', params: {} }));
      setTimeout(() => reject(new Error('owner stopped answering')), 3000);
    });
    assert.equal(again.ok, true);
    assert.equal(again.result.sessions.length, 0, 'the browser is gone, so the listing is empty');
  } finally {
    try {
      peer?.close();
    } catch {}
    try {
      browser.close();
    } catch {}
    bridge.close();
  }
});

test('a wrong token is rejected before any request is served', async () => {
  const port = await freePort();
  const bridge = new Bridge(port, TOKEN);
  assert.equal(await bridge.start(), 'primary');
  try {
    const code = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', token: 'wrong-token-wrong-token', proto: 2 })));
      ws.on('close', (c) => resolve(c));
      ws.on('error', reject);
    });
    assert.equal(code, 4001);
  } finally {
    bridge.close();
  }
});
