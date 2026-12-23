import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SessionRegistry,
  StaleSessionError,
  parseBrowserKey,
  targetKey,
} from '../../packages/mcp-server/dist/sessions.js';

const target = (over = {}) => ({ clientId: 1, tabId: 2, frameId: 0, docId: 'doc-1', terminalId: 't1', ...over });

test('the same target always yields the same opaque handle', () => {
  const r = new SessionRegistry();
  const a = r.issue(target());
  const b = r.issue(target());
  assert.equal(a, b);
  assert.match(a, /^s_[A-Za-z0-9_-]+$/);
  assert.ok(!a.includes(':'), 'handles must not expose the internal key format');
  assert.equal(r.size, 1);
});

test('terminal, document, frame or browser changes produce a fresh handle', () => {
  const r = new SessionRegistry();
  const seen = new Set();
  for (const t of [
    target(),
    target({ terminalId: 't2' }),
    target({ docId: 'doc-2' }),
    target({ frameId: 3 }),
    target({ clientId: 2 }),
  ]) {
    seen.add(r.issue(t));
  }
  assert.equal(seen.size, 5);
  assert.equal(r.size, 5);
});

test('unknown and legacy session ids are rejected as stale', () => {
  const r = new SessionRegistry();
  r.issue(target());
  for (const bad of ['c1:2:0:t1', 's_nope', '']) {
    assert.throws(
      () => r.resolve(bad),
      (e) => e instanceof StaleSessionError && e.code === 'STALE_SESSION' && /list_sessions/.test(e.message),
      bad
    );
  }
});

test('retainClient drops unseen targets and keeps the rest stable', () => {
  const r = new SessionRegistry();
  const t1 = target();
  const t2 = target({ terminalId: 't2' });
  const t3 = target({ terminalId: 't3' });
  const h1 = r.issue(t1);
  const h2 = r.issue(t2);
  const h3 = r.issue(t3);

  r.retainClient(1, new Set([targetKey(t1), targetKey(t3)]));
  assert.deepEqual(r.resolve(h1), t1);
  assert.throws(() => r.resolve(h2), StaleSessionError);
  assert.deepEqual(r.resolve(h3), t3);

  // Re-listing the remaining targets keeps their ids.
  assert.equal(r.issue(t1), h1);
  assert.equal(r.issue(t3), h3);
});

test('retainClient never affects another browser', () => {
  const r = new SessionRegistry();
  const other = target({ clientId: 9, terminalId: 't9' });
  const h = r.issue(other);
  r.retainClient(1, new Set());
  assert.deepEqual(r.resolve(h), other);
});

test('invalidateClient drops every handle for that browser only', () => {
  const r = new SessionRegistry();
  const a = r.issue(target());
  const b = r.issue(target({ clientId: 2 }));
  r.invalidateClient(1);
  assert.throws(() => r.resolve(a), StaleSessionError);
  assert.ok(r.resolve(b));
});

test('document replacement invalidates the old handle and issues a new one', () => {
  const r = new SessionRegistry();
  const before = target({ docId: 'doc-before' });
  const after = target({ docId: 'doc-after' });
  const hBefore = r.issue(before);
  r.retainClient(1, new Set([targetKey(after)]));
  const hAfter = r.issue(after);
  assert.notEqual(hBefore, hAfter);
  assert.throws(() => r.resolve(hBefore), StaleSessionError);
  assert.deepEqual(r.resolve(hAfter), after);
});

test('parseBrowserKey accepts document ids, uuids and legacy keys', () => {
  assert.deepEqual(parseBrowserKey('12:3:abcd:t4'), { tabId: 12, frameId: 3, docId: 'abcd', terminalId: 't4' });
  assert.deepEqual(parseBrowserKey('12:3:6f9619ff-8b86-d011-b42d-00c04fc964ff:t4'), {
    tabId: 12,
    frameId: 3,
    docId: '6f9619ff-8b86-d011-b42d-00c04fc964ff',
    terminalId: 't4',
  });
  assert.deepEqual(parseBrowserKey('12:3::t4'), { tabId: 12, frameId: 3, docId: '', terminalId: 't4' });
  assert.deepEqual(parseBrowserKey('12:3:t4'), { tabId: 12, frameId: 3, docId: '', terminalId: 't4' });
  assert.equal(parseBrowserKey('garbage'), null);
  assert.equal(parseBrowserKey('12:3:doc:notaterminal'), null);
});
