import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CommandTooLongError,
  buildPosixCommand,
  parsePosixCommand,
} from '../../packages/mcp-server/dist/command/profiles/posix.js';
import { beginRecord, endRecord } from '../../packages/mcp-server/dist/command/marker.js';

const ID = '0123456789abcdef0123456789abcdef';

test('round-trips multi-line, quoted and UTF-8 commands through base64', () => {
  const command = 'echo "a b"\necho 中文-$HOME\nprintf x';
  const { line, id, bytes } = buildPosixCommand(ID, command);
  assert.equal(id, ID);
  assert.equal(bytes, Buffer.byteLength(command, 'utf8'));
  const parsed = parsePosixCommand(line);
  assert.deepEqual(parsed, { id: ID, command });
});

test('the sent line never contains a complete result record', () => {
  const { line } = buildPosixCommand(ID, 'false');
  assert.equal(line.includes(beginRecord(ID)), false);
  assert.equal(line.includes(endRecord(ID, 0)), false);
  assert.equal(line.includes(`WSM:${ID}:E:`), false);
  assert.equal(line.includes(`WSM:${ID}:ERR:`), false);
  // The prefix itself may appear (it is assembled at runtime from the variable).
  assert.ok(line.includes(`WSM:${ID}:`));
});

test('decoding happens before BEGIN and eval; status is captured immediately', () => {
  const { line } = buildPosixCommand(ID, 'false');
  const decodeAt = line.indexOf('base64 -d');
  const beginAt = line.indexOf("printf '%sB!\\n'");
  const evalAt = line.indexOf('eval "$');
  assert.ok(decodeAt >= 0 && beginAt > decodeAt, 'BEGIN must print only after decoding');
  assert.ok(evalAt > beginAt, 'the command runs after BEGIN');
  // $? is captured right after eval, before anything else can overwrite it.
  const between = line.slice(evalAt, line.indexOf("printf '\\n%sE:%s!\\n'"));
  assert.ok(/&& __wsm_[0-9a-f]{8}_s=0 \|\| __wsm_[0-9a-f]{8}_s=\$\?; /.test(between), between);
});

test('decode failure branch prints only an ERR record', () => {
  const { line } = buildPosixCommand(ID, 'echo nope');
  assert.ok(line.includes("if [ $__wsm_01234567_d -ne 0 ]; then printf '%sERR:DECODE!\\n'"));
});

test('temporary variables are unique per run and cleaned up', () => {
  const a = buildPosixCommand(ID, 'echo a').line;
  const b = buildPosixCommand('fedcba9876543210fedcba9876543210', 'echo b').line;
  assert.ok(a.includes('__wsm_01234567_c'));
  assert.ok(b.includes('__wsm_fedcba98_c'));
  assert.ok(a.trimEnd().endsWith('unset __wsm_01234567_p __wsm_01234567_c __wsm_01234567_d __wsm_01234567_s'));
});

test('commands over the byte limit fail before anything is sent', () => {
  assert.throws(
    () => buildPosixCommand(ID, 'x'.repeat(100), { maxCommandBytes: 10 }),
    (e) => e instanceof CommandTooLongError && /COMMAND_TOO_LONG/.test(e.message) && e.code === 'COMMAND_TOO_LONG'
  );
});

test('commands over the encoded line limit fail before anything is sent', () => {
  assert.throws(
    () => buildPosixCommand(ID, 'echo hi', { maxLineChars: 40 }),
    (e) => e instanceof CommandTooLongError
  );
});

test('an empty command still produces a parseable wrapper', () => {
  const { line } = buildPosixCommand(ID, '');
  assert.deepEqual(parsePosixCommand(line), { id: ID, command: '' });
});

test('invalid run ids are rejected', () => {
  assert.throws(() => buildPosixCommand('nope', 'echo hi'));
  assert.throws(() => buildPosixCommand('', 'echo hi'));
});

test('parsePosixCommand ignores ordinary shell lines', () => {
  assert.equal(parsePosixCommand('echo hi'), null);
  assert.equal(parsePosixCommand(''), null);
});
