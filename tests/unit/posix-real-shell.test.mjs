// Runs the real POSIX wrapper through the host's /bin/sh. This is not a PTY and
// does not replace interactive testing, but it proves the generated line is
// valid shell syntax, decodes base64, preserves shell state, reports statuses
// and prints exactly the records the parser expects.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { buildPosixCommand } from '../../packages/mcp-server/dist/command/profiles/posix.js';
import { extractOutput, locateMarkers } from '../../packages/mcp-server/dist/command/marker.js';

const SH = process.platform === 'win32' ? null : '/bin/sh';
const probe = SH ? spawnSync(SH, ['-c', "printf %s 'aGk=' | base64 -d"], { encoding: 'utf8' }) : null;
const usable = !!(SH && probe && probe.status === 0 && probe.stdout.trim() === 'hi');
const skip = usable ? false : 'no /bin/sh with a working base64 -d';

const linesOf = (text) => text.split('\n').map((t) => ({ text: t, wrapped: null }));

function runScript(script) {
  const r = spawnSync(SH, [], { input: script, encoding: 'utf8' });
  return { stdout: r.stdout || '', status: r.status };
}

test('real /bin/sh: output, exit status and BEGIN/END records', { skip }, () => {
  const id = '11111111111111111111111111111111';
  const { stdout } = runScript(buildPosixCommand(id, 'echo one\n(exit 7)').line + '\n');
  const lines = linesOf(stdout);
  const m = locateMarkers(lines, id);
  assert.ok(m.begin, stdout);
  assert.equal(m.end?.code, 7);
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'one');
});

test('real /bin/sh: cwd, variables and shell state persist between runs', { skip }, () => {
  const a = '22222222222222222222222222222222';
  const b = '33333333333333333333333333333333';
  const script =
    buildPosixCommand(a, 'FOO=bar\ncd /').line + '\n' + buildPosixCommand(b, 'echo $FOO; pwd').line + '\n';
  const { stdout } = runScript(script);
  const lines = linesOf(stdout);
  const mb = locateMarkers(lines, b);
  assert.ok(mb.end, stdout);
  assert.equal(extractOutput(lines, mb.begin, mb.end).output, 'bar\n/');
});

test('real /bin/sh: wrapper temporary variables are cleaned up', { skip }, () => {
  const id = '44444444444444444444444444444444';
  const v = '__wsm_' + id.slice(0, 8);
  const script =
    buildPosixCommand(id, 'true').line + '\n' + buildPosixCommand(id.replace(/4/g, '5'), `echo "\${${v}_p-unset}"`).line + '\n';
  const { stdout } = runScript(script);
  const id2 = id.replace(/4/g, '5');
  const lines = linesOf(stdout);
  const m = locateMarkers(lines, id2);
  assert.ok(m.end, stdout);
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'unset');
});

test('real /bin/sh: decoder failure prints only ERR and does not run the payload', { skip }, () => {
  const id = '66666666666666666666666666666666';
  const good = buildPosixCommand(id, 'echo should-not-run').line;
  const bad = good.replace(/printf %s '[^']*'/, "printf %s '!'");
  const { stdout } = runScript(bad + '\n' + buildPosixCommand('77777777777777777777777777777777', 'echo after').line + '\n');
  const lines = linesOf(stdout);
  const m = locateMarkers(lines, id);
  assert.ok(m.err, stdout);
  assert.equal(m.err?.kind, 'DECODE');
  assert.equal(m.begin, null);
  assert.equal(m.end, null);
  assert.ok(!stdout.includes('should-not-run'), stdout);
  // The shell survives the failure and the next run still works.
  const next = locateMarkers(lines, '77777777777777777777777777777777');
  assert.equal(next.end?.code, 0);
});

test('real /bin/sh: no trailing newline and empty output are preserved', { skip }, () => {
  const a = '88888888888888888888888888888888';
  const b = '99999999999999999999999999999999';
  const { stdout } = runScript(
    buildPosixCommand(a, 'printf no-newline').line + '\n' + buildPosixCommand(b, 'true').line + '\n'
  );
  const lines = linesOf(stdout);
  const ma = locateMarkers(lines, a);
  const mb = locateMarkers(lines, b);
  assert.equal(extractOutput(lines, ma.begin, ma.end).output, 'no-newline');
  assert.equal(extractOutput(lines, mb.begin, mb.end).output, '');
});

test('real /bin/sh: exit codes 0, 1 and 255', { skip }, () => {
  const cases = [
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1', 'true', 0],
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2', 'false', 1],
    ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3', '(exit 255)', 255],
  ];
  const script = cases.map(([id, cmd]) => buildPosixCommand(id, cmd).line).join('\n') + '\n';
  const { stdout } = runScript(script);
  const lines = linesOf(stdout);
  for (const [id, , code] of cases) {
    const m = locateMarkers(lines, id);
    assert.equal(m.end?.code, code, `id ${id}\n${stdout}`);
  }
});

test('real /bin/sh: stderr written by the command is part of the captured output', { skip }, () => {
  const id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1';
  const line = buildPosixCommand(id, 'echo to-stderr >&2').line;
  const r = spawnSync(SH, ['-c', '{\n' + line + '\n} 2>&1'], { encoding: 'utf8' });
  const lines = linesOf(r.stdout || '');
  const m = locateMarkers(lines, id);
  assert.ok(m.end, r.stdout);
  assert.equal(extractOutput(lines, m.begin, m.end).output, 'to-stderr');
});
