import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenPainter, sanitizeLine } from '../../packages/mcp-server/dist/relay/screen.js';

test('mirrored lines cannot carry control sequences into the local terminal', () => {
  assert.equal(sanitizeLine('a\x1b[31mb\tc'), 'a[31mb    c');
  assert.equal(sanitizeLine('x\r\ny'), 'xy');
  assert.equal(sanitizeLine('plain'), 'plain');
});

test('the first frame enters the alternate screen and paints changed rows', () => {
  const painter = new ScreenPainter();
  const out = painter.render({ lines: ['one', 'two'], rows: 3, cols: 20, cursor: { x: 2, y: 1 } });
  assert.match(out, /\x1b\[\?1049h/);
  assert.match(out, /\x1b\[\?7l/, 'autowrap is disabled so long web rows clip');
  assert.match(out, /\x1b\[1;1H\x1b\[2Kone/);
  assert.match(out, /\x1b\[2;1H\x1b\[2Ktwo/);
  // The last row is empty and must not be rewritten; the cursor lands at 2;3.
  assert.ok(!out.includes('\x1b[3;1H'));
  assert.match(out, /\x1b\[2;3H/);
});

test('only the rows that changed are repainted', () => {
  const painter = new ScreenPainter();
  painter.render({ lines: ['alpha', 'beta'], rows: 2, cols: 10, cursor: { x: 0, y: 0 } });
  const out = painter.render({ lines: ['alpha', 'beta2'], rows: 2, cols: 10, cursor: { x: 0, y: 0 } });
  assert.ok(!out.includes('alpha'), 'unchanged rows are not rewritten');
  assert.match(out, /\x1b\[2;1H\x1b\[2Kbeta2/);
});

test('lookback rows above the viewport are not painted, removed rows are cleared', () => {
  const painter = new ScreenPainter();
  // Three physical lines for a two-row viewport: the first is wrap lookback.
  const first = painter.render({ lines: ['lookback', 'visible-1', 'visible-2'], rows: 2, cols: 20, cursor: null });
  assert.ok(!first.includes('lookback'));
  assert.match(first, /visible-1/);
  assert.match(first, /visible-2/);

  const out = painter.render({ lines: ['only'], rows: 1, cols: 20, cursor: null });
  assert.match(out, /\x1b\[1;1H\x1b\[2Konly/);
  assert.match(out, /\x1b\[2;1H\x1b\[2K/, 'the row that disappeared is erased');
});

test('stop restores autowrap and leaves the alternate screen', () => {
  const painter = new ScreenPainter();
  painter.render({ lines: ['x'], rows: 1, cols: 5, cursor: null });
  const out = painter.stop();
  assert.match(out, /\x1b\[\?7h/);
  assert.match(out, /\x1b\[\?1049l/);
});
