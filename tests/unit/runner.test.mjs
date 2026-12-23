import test from 'node:test';
import assert from 'node:assert/strict';
import { runShellCommand } from '../../packages/mcp-server/dist/command/runner.js';
import { parsePosixCommand } from '../../packages/mcp-server/dist/command/profiles/posix.js';
import { makeDeps, makeFakeShell } from './support/fake-shell.mjs';

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

async function run(shell, opts, overrides) {
  const { deps } = makeDeps(shell, overrides);
  return runShellCommand({ runId: ID, timeoutMs: 800, ...opts }, deps);
}

test('R1: markers split over two and three physical rows (40 columns) still complete once', async () => {
  const shell = makeFakeShell({ columns: 40 });
  const noOutput = await run(shell, { command: 'exit 123' });
  assert.equal(noOutput.ok, true);
  assert.equal(noOutput.exit_code, 123);
  assert.equal(noOutput.timed_out, false);
  assert.equal(noOutput.output, '');

  const withOutput = await run(shell, { command: 'echo hello' });
  assert.equal(withOutput.ok, true);
  assert.equal(withOutput.exit_code, 0);
  assert.equal(withOutput.output, 'hello');
  assert.equal(shell.state.interrupts, 0);
  assert.equal(shell.state.sends.length, 2);
});

test('R1: output plus a split END record is attributed to the run', async () => {
  const shell = makeFakeShell({ columns: 40 });
  const r = await run(shell, { command: 'exit 123' });
  assert.equal(r.exit_code, 123);
});

test('R2: an exit code split as 1|23 does not complete early and yields 123', async () => {
  const shell = makeFakeShell({ columns: 43 }); // END record "WSM:<32>:E:123!" is 43 chars
  const r = await run(shell, { command: 'exit 123' });
  assert.equal(r.exit_code, 123);
  assert.equal(r.timed_out, false);
});

test('R3: decode failure is reported and nothing is executed', async () => {
  const shell = makeFakeShell();
  shell.state.decodeBroken = true;
  const r = await run(shell, { command: 'echo should-not-run' });
  assert.equal(r.ok, false);
  assert.equal(r.error_code, 'DECODE_FAILED');
  assert.equal(r.delivery, 'dispatched');
  assert.deepEqual(shell.state.executed, []);
  assert.ok(!shell.state.sends.some((s) => s.includes('\x03')));
});

test('R03: pre-dispatch refusals stay not_sent and keep their error code', async () => {
  for (const code of ['INPUT_AMBIGUOUS', 'READ_ONLY', 'STALE_SESSION']) {
    const shell = makeFakeShell();
    const r = await run(shell, { command: 'echo hi' }, {
      send: async () => {
        throw new Error(code + ': refused before dispatch');
      },
    });
    assert.equal(r.delivery, 'not_sent', code);
    assert.equal(r.error_code, code, code);
    assert.equal(r.exit_code, null, code);
  }
});

test('R03: a send failure without a known pre-dispatch code is delivery unknown', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'echo hi' }, {
    send: async () => {
      throw new Error('socket closed while writing');
    },
  });
  assert.equal(r.delivery, 'unknown');
  assert.equal(r.error_code, 'DELIVERY_UNKNOWN');
  assert.match(r.message, /may or may not be running/);
});

test('normal run: stdout, non-zero status and output trimming', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'echo a\necho b' });
  assert.equal(r.ok, true);
  assert.equal(r.exit_code, 0);
  assert.equal(r.output, 'a\nb');
  assert.equal(r.delivery, 'dispatched');
  assert.equal(r.truncated, false);

  const fail = await run(shell, { command: 'fail' });
  assert.equal(fail.exit_code, 1);
  assert.equal(fail.output, 'boom');
});

test('output without a trailing newline is preserved', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'printf no-newline' });
  assert.equal(r.output, 'no-newline');
});

test('empty output is empty', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'exit 0' });
  assert.equal(r.output, '');
  assert.equal(r.exit_code, 0);
});

test('echo disabled does not break extraction', async () => {
  const shell = makeFakeShell({ echoInput: false });
  const r = await run(shell, { command: 'echo quiet' });
  assert.equal(r.exit_code, 0);
  assert.equal(r.output, 'quiet');
});

test('alt screen is refused before anything is written', async () => {
  const shell = makeFakeShell({ altScreen: true });
  const r = await run(shell, { command: 'echo nope' });
  assert.equal(r.ok, false);
  assert.equal(r.error_code, 'ALT_SCREEN');
  assert.equal(r.delivery, 'not_sent');
  assert.deepEqual(shell.state.sends, []);
});

test('oversized commands fail before anything is written', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'x'.repeat(1000), maxCommandBytes: 10 });
  assert.equal(r.error_code, 'COMMAND_TOO_LONG');
  assert.equal(r.delivery, 'not_sent');
  assert.deepEqual(shell.state.sends, []);
});

test('a failing send is reported as unknown delivery and never retried', async () => {
  const shell = makeFakeShell();
  let sends = 0;
  const r = await run(shell, { command: 'echo hi' }, {
    send: async () => {
      sends++;
      throw new Error('socket closed');
    },
  });
  assert.equal(r.error_code, 'DELIVERY_UNKNOWN');
  assert.equal(r.delivery, 'unknown');
  assert.equal(sends, 1);
});

test('timeout with on_timeout=report leaves the command running (no Ctrl+C)', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'hang', timeoutMs: 400 });
  assert.equal(r.ok, false);
  assert.equal(r.timed_out, true);
  assert.equal(r.error_code, 'TIMEOUT');
  assert.equal(r.truncated_reason, 'TIMEOUT');
  assert.equal(r.output_source, 'screen_tail');
  assert.equal(r.interrupted, false);
  assert.equal(shell.state.interrupts, 0);
  assert.equal(shell.state.sends.length, 1, 'the command line must be sent exactly once');
  assert.ok(r.output.length > 0);
});

test('R08: output_mode=raw preserves trailing spaces while normalized trims them', async () => {
  const shell = makeFakeShell();
  const raw = await run(shell, { command: 'echo tail  ', outputMode: 'raw' });
  assert.equal(raw.output_mode, 'raw');
  assert.equal(raw.output, 'tail  ');
  const normalized = await run(shell, { command: 'echo tail  ' });
  assert.equal(normalized.output_mode, 'normalized');
  assert.equal(normalized.output, 'tail');
});

test('timeout with on_timeout=interrupt sends exactly one Ctrl+C and the session recovers', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'hang', timeoutMs: 400, onTimeout: 'interrupt' });
  assert.equal(r.timed_out, true);
  assert.equal(r.interrupted, true);
  assert.equal(shell.state.interrupts, 1);
  assert.ok(shell.state.sends.some((s) => s === '\x03'));
  assert.equal(shell.state.hanging, false);

  const after = await run(shell, { command: 'echo recovered' });
  assert.equal(after.exit_code, 0);
  assert.equal(after.output, 'recovered');
});

test('R06: a completion that appears only after the deadline is reported as TIMEOUT without a post-deadline backfill', async () => {
  const shell = makeFakeShell();
  shell.state.holdEnd = 6; // would only appear on an extra history read
  let historyReads = 0;
  const { deps } = makeDeps(shell, {
    snapshot: async (view) => {
      if (view.scrollback) historyReads++;
      return shell.snapshot(view);
    },
  });
  const r = await runShellCommand({ runId: ID, timeoutMs: 500, command: 'echo late' }, deps);
  assert.equal(r.ok, false);
  assert.equal(r.timed_out, true);
  assert.equal(r.output_source, 'screen_tail');
  assert.equal(historyReads, 0, 'the exhausted budget must not start a 4s backfill');
});

test('R06: post-dispatch snapshots read the buffer tail, not the user viewport', async () => {
  const shell = makeFakeShell();
  const views = [];
  const { deps } = makeDeps(shell, {
    snapshot: async (view) => {
      views.push(view);
      return shell.snapshot(view);
    },
  });
  const r = await runShellCommand({ runId: ID, timeoutMs: 800, command: 'echo tail-view' }, deps);
  assert.equal(r.ok, true);
  assert.deepEqual(views[0], { scrollback: false, view: 'viewport' });
  assert.ok(views.length > 1);
  assert.ok(views.slice(1).every((v) => v.view === 'tail'), JSON.stringify(views));
  assert.equal(r.output, 'tail-view');
});

test('output that scrolled past the viewport is recovered from history', async () => {
  const shell = makeFakeShell({ history: 500 });
  const r = await run(shell, { command: 'seq 30' });
  assert.equal(r.ok, true);
  assert.equal(r.exit_code, 0);
  assert.equal(r.output.split('\n').length, 30);
  assert.equal(r.output.split('\n')[0], '1');
  assert.equal(r.output.split('\n')[29], '30');
  assert.equal(r.truncated, false);
});

test('BEGIN that left even the scrollback is reported as truncated, not invented', async () => {
  const shell = makeFakeShell({ history: 10 });
  const r = await run(shell, { command: 'seq 30' });
  assert.equal(r.ok, true);
  assert.equal(r.exit_code, 0);
  assert.equal(r.output, '');
  assert.equal(r.truncated, true);
  assert.equal(r.truncated_reason, 'BEGIN_MISSING');
});

test('output over the character cap keeps the tail and marks truncation', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'seq 300', maxOutputChars: 100 });
  assert.equal(r.exit_code, 0);
  assert.equal(r.truncated, true);
  assert.equal(r.truncated_reason, 'OUTPUT_TOO_LONG');
  assert.ok(r.output.endsWith('300'));
  assert.ok(r.output.startsWith('...(earlier output truncated)...'));
});

test('invalid caller run_id is rejected before any write', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'echo hi', runId: 'not-hex' });
  assert.equal(r.error_code, 'INVALID_RUN_ID');
  assert.deepEqual(shell.state.sends, []);
});

test('the same command is sent once even when polling many times', async () => {
  const shell = makeFakeShell();
  const r = await run(shell, { command: 'seq 5', timeoutMs: 2000, pollMs: 20 });
  assert.equal(r.ok, true);
  assert.equal(shell.state.sends.length, 1);
});

test('wrapper and parsed command agree on what was dispatched', async () => {
  const shell = makeFakeShell();
  const command = 'echo "a b"\necho 中文';
  await run(shell, { command });
  const parsed = parsePosixCommand(shell.state.sends[0].replace(/\r$/, ''));
  assert.deepEqual(parsed, { id: ID, command });
  assert.deepEqual(shell.state.executed, [command]);
});
