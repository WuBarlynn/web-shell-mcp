import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginRecord,
  endRecord,
  errRecord,
  extractOutput,
  isRunId,
  locateMarkers,
  newRunId,
  physicalLines,
} from '../../packages/mcp-server/dist/command/marker.js';
import { buildPosixCommand } from '../../packages/mcp-server/dist/command/profiles/posix.js';

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const OTHER = 'ffffffffffffffffffffffffffffffff';

const row = (text, wrapped = null) => ({ text, wrapped });

/** Chunk one logical line into physical rows of `width` cells. */
function wrapLine(text, width) {
  const out = [];
  if (text === '') return [row('', false)];
  for (let i = 0; i < text.length; i += width) out.push(row(text.slice(i, i + width), i > 0));
  return out;
}

/** Render a logical document (arrays of lines) at a fixed column width. */
function wrapLines(lines, width) {
  return lines.flatMap((line) => wrapLine(line, width));
}

test('newRunId is opaque hex and unique', () => {
  const a = newRunId();
  const b = newRunId();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  assert.equal(isRunId(a), true);
  assert.equal(isRunId('nope'), false);
});

test('single-line BEGIN/END: exit code and output extracted', () => {
  const lines = [row('$ cmd'), row(beginRecord(ID)), row('hello'), row(endRecord(ID, 123)), row('$ ')];
  const m = locateMarkers(lines, ID);
  assert.ok(m.begin);
  assert.ok(m.end);
  assert.equal(m.end.code, 123);
  const ex = extractOutput(lines, m.begin, m.end);
  assert.deepEqual(ex, { output: 'hello', truncated: false });
});

test('BEGIN split at every character position (2 rows, soft wrap)', () => {
  const rec = beginRecord(ID);
  for (let cut = 1; cut < rec.length; cut++) {
    const lines = [row(rec.slice(0, cut), false), row(rec.slice(cut), true), row('hello'), row(endRecord(ID, 0))];
    const m = locateMarkers(lines, ID);
    assert.ok(m.begin, `BEGIN not found when cut at ${cut}`);
    assert.equal(m.end.code, 0);
    assert.equal(extractOutput(lines, m.begin, m.end).output, 'hello');
  }
});

test('END split at every character position, including the status digits', () => {
  const rec = endRecord(ID, 123);
  for (let cut = 1; cut < rec.length; cut++) {
    const lines = [row(beginRecord(ID)), row('hello'), row(rec.slice(0, cut), false), row(rec.slice(cut), true)];
    const m = locateMarkers(lines, ID);
    assert.ok(m.end, `END not found when cut at ${cut}`);
    assert.equal(m.end.code, 123, `wrong code when cut at ${cut}`);
    assert.equal(extractOutput(lines, m.begin, m.end).output, 'hello');
  }
});

test('BEGIN/END split across three rows (R1 threeRows)', () => {
  const rec = beginRecord(ID);
  const end = endRecord(ID, 123);
  const lines = [
    row(rec.slice(0, 5), false),
    row(rec.slice(5, 10), true),
    row(rec.slice(10) + 'x', true), // record + output starting on the last row
    row('hello'),
    row(end.slice(0, 7), false),
    row(end.slice(7, 20), true),
    row(end.slice(20), true),
  ];
  const m = locateMarkers(lines, ID);
  assert.ok(m.begin);
  assert.ok(m.end);
  assert.equal(m.end.code, 123);
  // "x" trails the BEGIN record on the same physical row and belongs to output.
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'x\nhello');
});

test('status code split 1 | 23 does not complete early and later yields 123 (R2)', () => {
  const partial = `WSM:${ID}:E:1`;
  const first = [row(beginRecord(ID)), row('hello'), row(partial)];
  assert.equal(locateMarkers(first, ID).end, null);

  const second = [row(beginRecord(ID)), row('hello'), row(partial, false), row('23!', true)];
  const m = locateMarkers(second, ID);
  assert.ok(m.end);
  assert.equal(m.end.code, 123);
});

test('every column width wraps records and output correctly', () => {
  for (const width of [8, 16, 40, 80, 120]) {
    const logical = ['$ cmd', beginRecord(ID), 'hello', 'second line', endRecord(ID, 9), '$ '];
    const lines = wrapLines(logical, width);
    const m = locateMarkers(lines, ID);
    assert.ok(m.begin, `width ${width}: no BEGIN`);
    assert.ok(m.end, `width ${width}: no END`);
    assert.equal(m.end.code, 9);
    assert.equal(extractOutput(lines, m.begin, m.end).output, 'hello\nsecond line', `width ${width}`);
  }
});

test('accepts POSIX status codes 0/1/9/10/123/255 and rejects 256/999', () => {
  for (const code of [0, 1, 9, 10, 123, 255]) {
    const m = locateMarkers([row(beginRecord(ID)), row(endRecord(ID, code))], ID);
    assert.equal(m.end?.code, code);
  }
  for (const bad of [256, 999]) {
    const m = locateMarkers([row(beginRecord(ID)), row(`WSM:${ID}:E:${bad}!`)], ID);
    assert.equal(m.end, null, `code ${bad} must not complete`);
  }
});

test('a partially written record without the trailing bang never completes', () => {
  const m = locateMarkers([row(beginRecord(ID)), row('out'), row(`WSM:${ID}:E:12`)], ID);
  assert.equal(m.end, null);
});

test('the echoed wrapper line cannot be mistaken for a record', () => {
  const { line } = buildPosixCommand(ID, 'echo hello');
  assert.ok(!line.includes(beginRecord(ID)), 'BEGIN record must not appear verbatim in the echo');
  assert.ok(!line.includes(`WSM:${ID}:E:`), 'END record must not appear verbatim in the echo');
  const echo = wrapLines(['$ ' + line, 'hello'], 80);
  const m = locateMarkers(echo, ID);
  assert.equal(m.begin, null);
  assert.equal(m.end, null);
});

test('a stale record from another run is ignored', () => {
  const lines = [row(beginRecord(OTHER)), row('old'), row(endRecord(OTHER, 0)), row(beginRecord(ID)), row('new'), row(endRecord(ID, 1))];
  const m = locateMarkers(lines, ID);
  assert.equal(m.end?.code, 1);
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'new');
});

test('a record cannot cross a hard line break', () => {
  const rec = beginRecord(ID);
  // Soft wrap (wrapped: true) is a valid continuation.
  const soft = [row(rec.slice(0, 10), false), row(rec.slice(10), true)];
  assert.ok(locateMarkers(soft, ID).begin);

  // A hard break is not: the two rows are unrelated lines that happen to look
  // like the two halves of a record.
  const hard = [row(rec.slice(0, 10), false), row(rec.slice(10), false)];
  assert.equal(locateMarkers(hard, ID).begin, null);
});

test('unknown wrapping (canvas/hterm) still joins a split record', () => {
  const rec = beginRecord(ID);
  const lines = [row(rec.slice(0, 12), null), row(rec.slice(12) + 'out', null), row(endRecord(ID, 7), null)];
  const m = locateMarkers(lines, ID);
  assert.ok(m.begin);
  assert.equal(m.end?.code, 7);
  // Unknown wrap boundaries are preserved as line breaks in the output.
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'out');
});

test('record spanning more rows than the join budget is rejected', () => {
  const rec = beginRecord(ID);
  const lines = [...rec].map((ch, i) => row(ch, i === 0 ? false : true));
  assert.equal(locateMarkers(lines, ID, { maxJoinLines: 8 }).begin, null);
  assert.ok(locateMarkers(lines, ID, { maxJoinLines: 64 }).begin);
});

test('scan window limits are respected', () => {
  const lines = [row(beginRecord(ID)), ...Array.from({ length: 50 }, (_, i) => row(`line ${i}`)), row(endRecord(ID, 0))];
  assert.ok(locateMarkers(lines, ID, { maxScanLines: 100 }).begin);
  assert.equal(locateMarkers(lines, ID, { maxScanLines: 5 }).begin, null);
});

test('missing BEGIN yields truncated output instead of guessing', () => {
  const lines = [row('$ junk from an old command'), row('more junk'), row(endRecord(ID, 0))];
  const m = locateMarkers(lines, ID);
  assert.equal(m.begin, null);
  assert.ok(m.end);
  const ex = extractOutput(lines, m.begin, m.end);
  assert.deepEqual(ex, { output: '', truncated: true, reason: 'BEGIN_MISSING' });
});

test('output keeps a missing trailing newline out of the result', () => {
  const lines = [row(beginRecord(ID)), row('no-newline-output'), row(endRecord(ID, 0))];
  const m = locateMarkers(lines, ID);
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'no-newline-output');
});

test('empty output is empty, not a stray newline', () => {
  const lines = [row(beginRecord(ID)), row(endRecord(ID, 0))];
  const m = locateMarkers(lines, ID);
  assert.equal(extractOutput(lines, m.begin, m.end).output, '');
});

test('interior blank lines survive extraction', () => {
  const lines = [row(beginRecord(ID)), row('a'), row(''), row('b'), row(endRecord(ID, 0))];
  const m = locateMarkers(lines, ID);
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'a\n\nb');
});

test('long output is tail-truncated with a reason', () => {
  const lines = [row(beginRecord(ID)), row('x'.repeat(100)), row(endRecord(ID, 0))];
  const m = locateMarkers(lines, ID);
  const ex = extractOutput(lines, m.begin, m.end, { maxChars: 10 });
  assert.equal(ex.truncated, true);
  assert.equal(ex.reason, 'OUTPUT_TOO_LONG');
  assert.ok(ex.output.endsWith('x'.repeat(10)));
  assert.ok(ex.output.startsWith('...(earlier output truncated)...'));
});

test('ERR record is located with its kind', () => {
  const lines = [row(beginRecord(ID)), row(errRecord(ID, 'DECODE'))];
  const m = locateMarkers(lines, ID);
  assert.ok(m.err);
  assert.equal(m.err.kind, 'DECODE');
  assert.equal(m.end, null);
});

test('R08: raw extraction keeps user trailing whitespace, normalized trims it', () => {
  const lines = [row(beginRecord(ID)), row('tail  '), row(''), row(''), row(endRecord(ID, 0))];
  const m = locateMarkers(lines, ID);
  const normalized = extractOutput(lines, m.begin, m.end);
  assert.equal(normalized.output, 'tail');
  const raw = extractOutput(lines, m.begin, m.end, { preserveTrailingWhitespace: true });
  assert.equal(raw.output, 'tail  \n\n');
});

test('physicalLines prefers rows with wrap metadata and falls back to text', () => {
  const withRows = physicalLines({ text: 'ignored', lines: [row('a', true), row('b', false)] });
  assert.deepEqual(withRows, [{ text: 'a', wrapped: true }, { text: 'b', wrapped: false }]);

  const fromText = physicalLines({ text: 'a\nb' });
  assert.deepEqual(fromText, [{ text: 'a', wrapped: null }, { text: 'b', wrapped: null }]);
});

test('malformed run ids never match', () => {
  const lines = [row('WSM:zzz:B!'), row('WSM:zzz:E:0!')];
  assert.deepEqual(locateMarkers(lines, 'zzz'), { begin: null, end: null, err: null, psEnd: null });
});
