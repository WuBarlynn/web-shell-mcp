import test from 'node:test';
import assert from 'node:assert/strict';
import { PatternTimeoutError, RegexService } from '../../packages/mcp-server/dist/regex.js';

test('findLast returns the newest matching line', () => {
  const svc = new RegexService();
  try {
    const r = svc.findLast('^done$', ['start', 'done', 'middle', 'done', 'tail']);
    assert.deepEqual(r, { line: 'done', index: 3 });
    const none = svc.findLast('NO_SUCH', ['a', 'b']);
    assert.deepEqual(none, { line: null, index: -1 });
    // An empty matching line is a valid match, not "no match".
    const empty = svc.findLast('^$', ['a', '', 'b']);
    assert.deepEqual(empty, { line: '', index: 1 });
  } finally {
    svc.close();
  }
});

test('invalid and over-long patterns are rejected before matching', () => {
  const svc = new RegexService();
  try {
    assert.throws(() => svc.validate('('), /PATTERN_INVALID/);
    assert.throws(() => svc.validate(''), /PATTERN_INVALID/);
    assert.throws(() => svc.validate('x'.repeat(600)), /PATTERN_INVALID/);
    assert.throws(() => svc.findLast('(', ['a']), /PATTERN_INVALID/);
  } finally {
    svc.close();
  }
});

test('catastrophic backtracking is cut off and the service stays usable', () => {
  const svc = new RegexService();
  try {
    const evil = '^(a+)+$';
    const input = 'a'.repeat(30) + 'b';
    const started = Date.now();
    assert.throws(
      () => svc.findLast(evil, [input], 300),
      (e) => e instanceof PatternTimeoutError && e.code === 'PATTERN_BUDGET_EXCEEDED'
    );
    assert.ok(Date.now() - started < 2000, 'the timeout must return promptly');
    // The next call works normally.
    const ok = svc.findLast('^ready$', ['ready'], 2000);
    assert.deepEqual(ok, { line: 'ready', index: 0 });
  } finally {
    svc.close();
  }
});

test('large histories are evaluated within the default budget', () => {
  const svc = new RegexService();
  try {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const r = svc.findLast('^line 1999$', lines);
    assert.deepEqual(r, { line: 'line 1999', index: 1999 });
  } finally {
    svc.close();
  }
});
