import test from 'node:test';
import assert from 'node:assert/strict';
import { runShellCommand } from '../../packages/mcp-server/dist/command/runner.js';
import {
  buildPowerShellCommand,
  parsePowerShellCommand,
} from '../../packages/mcp-server/dist/command/profiles/powershell.js';
import { locateMarkers, psEndRecord } from '../../packages/mcp-server/dist/command/marker.js';
import { makeDeps } from './support/fake-shell.mjs';
import { makeFakePowerShell } from './support/fake-powershell.mjs';

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

function rowsOf(text, wrapped = true) {
  return text.split('\n').map((t) => ({ text: t, wrapped }));
}

async function runPs(shell, opts, overrides) {
  const { deps } = makeDeps(shell, overrides);
  return runShellCommand({ runId: ID, timeoutMs: 800, profile: 'powershell', ...opts }, deps);
}

test('PowerShell wrapper: build and parse round-trip Unicode, quotes and multi-line', () => {
  const command = 'echo "中文 ✓"\n$x = \'it\'\'s\'\nWrite-Output $x';
  const built = buildPowerShellCommand(ID, command);
  assert.equal(built.id, ID);
  assert.ok(built.bytes > command.length);
  const parsed = parsePowerShellCommand(built.line);
  assert.deepEqual(parsed, { id: ID, command });
});

test('PowerShell wrapper: invalid run ids and oversized commands are rejected before sending', () => {
  assert.throws(() => buildPowerShellCommand('nope', 'echo hi'), /invalid run id/);
  assert.throws(() => buildPowerShellCommand(ID, 'x'.repeat(64 * 1024)), /COMMAND_TOO_LONG/);
});

test('PowerShell wrapper: the echoed command line contains no complete record', () => {
  const built = buildPowerShellCommand(ID, 'echo hi');
  const echo = rowsOf(built.line);
  const markers = locateMarkers(echo, ID);
  assert.equal(markers.begin, null);
  assert.equal(markers.end, null);
  assert.equal(markers.err, null);
  assert.equal(markers.psEnd, null);
});

test('PowerShell records: success, native code, failure and partial records', () => {
  const ok = locateMarkers(rowsOf(`WSM:${ID}:B!\n${psEndRecord(ID, true, 0)}`), ID);
  assert.ok(ok.psEnd);
  assert.equal(ok.psEnd.succeeded, true);
  assert.equal(ok.psEnd.code, 0);

  const cmdlet = locateMarkers(rowsOf(`WSM:${ID}:B!\n${psEndRecord(ID, true, null)}`), ID);
  assert.equal(cmdlet.psEnd.code, null);
  assert.equal(cmdlet.psEnd.succeeded, true);

  const failed = locateMarkers(rowsOf(`WSM:${ID}:B!\n${psEndRecord(ID, false, null)}`), ID);
  assert.equal(failed.psEnd.succeeded, false);
  assert.equal(failed.psEnd.code, null);

  const negative = locateMarkers(rowsOf(`WSM:${ID}:B!\n${psEndRecord(ID, true, -1073741510)}`), ID);
  assert.equal(negative.psEnd.code, -1073741510);

  const partial = locateMarkers(rowsOf(`WSM:${ID}:B!\nWSM:${ID}:P:1:12`), ID);
  assert.equal(partial.psEnd, null);

  const stale = locateMarkers(rowsOf(`WSM:${ID}:B!\n${psEndRecord('ffffffffffffffffffffffffffffffff', true, 0)}`), ID);
  assert.equal(stale.psEnd, null);
});

test('PowerShell records: a record split over soft-wrapped rows still completes once', () => {
  const rec = psEndRecord(ID, true, 123);
  const cut = 10;
  const lines = [
    { text: `WSM:${ID}:B!`, wrapped: false },
    { text: rec.slice(0, cut), wrapped: false },
    { text: rec.slice(cut), wrapped: true },
  ];
  const m = locateMarkers(lines, ID);
  assert.ok(m.psEnd);
  assert.equal(m.psEnd.succeeded, true);
  assert.equal(m.psEnd.code, 123);
});

test('PowerShell records: a hard line break inside a record does not complete it', () => {
  const rec = psEndRecord(ID, true, 123);
  const lines = [
    { text: `WSM:${ID}:B!`, wrapped: false },
    { text: rec.slice(0, 10), wrapped: false },
    { text: rec.slice(10), wrapped: false },
  ];
  assert.equal(locateMarkers(lines, ID).psEnd, null);
});

test('PowerShell runner: cmdlet-only command reports success without a fabricated exit code', async () => {
  const shell = makeFakePowerShell();
  const r = await runPs(shell, { command: 'echo hello' });
  assert.equal(r.ok, true);
  assert.equal(r.succeeded, true);
  assert.equal(r.exit_code, null);
  assert.equal(r.output, 'hello');
  assert.equal(r.delivery, 'dispatched');
  assert.equal(r.timed_out, false);
  assert.deepEqual(shell.state.executed, ['echo hello']);
});

test('PowerShell runner: native exit code is attributed to the run', async () => {
  const shell = makeFakePowerShell();
  const r = await runPs(shell, { command: 'native 3' });
  assert.equal(r.ok, true);
  assert.equal(r.succeeded, true);
  assert.equal(r.exit_code, 3);
});

test('PowerShell runner: non-terminating failure reports succeeded=false without an exit code', async () => {
  const shell = makeFakePowerShell();
  const r = await runPs(shell, { command: 'fail' });
  assert.equal(r.ok, true);
  assert.equal(r.succeeded, false);
  assert.equal(r.exit_code, null);
  assert.equal(r.output, 'boom');
});

test('PowerShell runner: a terminating exception is reported and never resent', async () => {
  const shell = makeFakePowerShell();
  const r = await runPs(shell, { command: 'throw' });
  assert.equal(r.ok, false);
  assert.equal(r.error_code, 'POWERSHELL_EXCEPTION');
  assert.equal(r.delivery, 'dispatched');
  assert.equal(shell.state.sends.length, 1);
  assert.equal(shell.state.interrupts, 0);
});

test('PowerShell runner: timeout reports without interrupting unless asked, and never resends', async () => {
  const shell = makeFakePowerShell();
  const r = await runPs(shell, { command: 'hang', timeoutMs: 300 });
  assert.equal(r.timed_out, true);
  assert.equal(r.delivery, 'dispatched');
  assert.equal(r.exit_code, null);
  assert.equal(shell.state.interrupts, 0);
  assert.equal(shell.state.sends.length, 1);
});

test('PowerShell wrapper: completion survives narrow terminals and split records', async () => {
  const shell = makeFakePowerShell({ columns: 40 });
  const r = await runPs(shell, { command: 'native 7' });
  assert.equal(r.ok, true);
  assert.equal(r.exit_code, 7);
  assert.equal(r.timed_out, false);
});

test('PowerShell runner: default profile stays POSIX', async () => {
  const shell = makeFakePowerShell();
  const { deps } = makeDeps(shell);
  const r = await runShellCommand({ runId: ID, timeoutMs: 400, command: 'echo hi' }, deps);
  // The fake PowerShell does not understand the POSIX wrapper, so this run times out.
  assert.equal(r.timed_out, true);
  assert.equal(r.succeeded, undefined);
});
