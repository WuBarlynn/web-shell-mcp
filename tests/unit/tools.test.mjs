import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTools } from '../../packages/mcp-server/dist/tools.js';
import { runShellCommand } from '../../packages/mcp-server/dist/command/runner.js';
import { makeDeps, makeFakeShell } from './support/fake-shell.mjs';
import { makeFakePowerShell } from './support/fake-powershell.mjs';

const SESSION = 's_testsession';
const RUN_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

function setup(shellOpts = {}, { powerShell = false } = {}) {
  const shell = powerShell
    ? makeFakePowerShell({ columns: 40, ...shellOpts })
    : makeFakeShell({ columns: 40, ...shellOpts });
  const tools = new Map();
  const server = {
    registerTool(name, _schema, fn) {
      tools.set(name, fn);
    },
  };
  const bridge = {
    clientCount: 1,
    failNext: null,
    async listSessions() {
      return [
        {
          session: SESSION,
          title: 'Bastion test session',
          url: 'https://bastion.example.com/#/terminal',
          cols: 40,
          rows: 24,
          mode: 'instance',
          altScreen: shell.state.altScreen,
          visible: true,
          browser: 1,
          warnings: [],
        },
      ];
    },
    async requestSession(session, method, params) {
      if (method === 'snapshot') {
        bridge.lastSnapshotParams = params;
        return shell.snapshot({ scrollback: !!params.scrollback });
      }
      throw new Error('unexpected method ' + method);
    },
    async runCommand(session, opts) {
      if (bridge.failNext) {
        const message = bridge.failNext;
        bridge.failNext = null;
        throw new Error(message);
      }
      const { deps } = makeDeps(shell);
      return runShellCommand({ ...opts, runId: RUN_ID }, deps);
    },
    async sendInput(session, data) {
      if (bridge.failNext) {
        const message = bridge.failNext;
        bridge.failNext = null;
        throw new Error(message);
      }
      return shell.send(data);
    },
    async sendInputActions(session, actions) {
      if (bridge.failNext) {
        const message = bridge.failNext;
        bridge.failNext = null;
        throw new Error(message);
      }
      bridge.lastActions = actions;
      return { mode: 'actions' };
    },
  };
  registerTools(server, bridge);
  return { shell, tools, bridge };
}

const json = (result) => JSON.parse(result.content[0].text);

test('exactly the five documented tools are registered', () => {
  const { tools } = setup();
  assert.deepEqual([...tools.keys()].sort(), ['list_sessions', 'read_screen', 'run_command', 'send_input', 'wait_for']);
});

test('run_command returns structured JSON and completes a wrapped marker', async () => {
  const { tools, shell } = setup();
  const res = await tools.get('run_command')({ session: SESSION, command: 'echo hello world' });
  assert.equal(res.isError, undefined);
  const out = json(res);
  assert.equal(out.ok, true);
  assert.equal(out.exit_code, 0);
  assert.equal(out.output, 'hello world');
  assert.equal(out.delivery, 'dispatched');
  assert.equal(out.run_id, RUN_ID);
  assert.equal(out.profile, 'posix');
  assert.equal(shell.state.sends.length, 1);
});

test('run_command propagates a split non-zero exit code (R2) through the tool layer', async () => {
  const { tools } = setup({ columns: 43 });
  const out = json(await tools.get('run_command')({ session: SESSION, command: 'exit 123' }));
  assert.equal(out.exit_code, 123);
  assert.equal(out.timed_out, false);
});

test('run_command output_mode=raw preserves user trailing spaces', async () => {
  const { tools } = setup();
  const out = json(await tools.get('run_command')({ session: SESSION, command: 'echo tail  ', output_mode: 'raw' }));
  assert.equal(out.output_mode, 'raw');
  assert.equal(out.output, 'tail  ');
  const normalized = json(await tools.get('run_command')({ session: SESSION, command: 'echo tail  ' }));
  assert.equal(normalized.output, 'tail');
});

test('run_command profile=powershell reaches the runner and reports succeeded without a fake exit code', async () => {
  const { tools } = setup({}, { powerShell: true });
  const res = await tools.get('run_command')({ session: SESSION, command: 'echo hi', profile: 'powershell' });
  assert.equal(res.isError, undefined);
  const out = json(res);
  assert.equal(out.ok, true);
  assert.equal(out.succeeded, true);
  assert.equal(out.profile, 'powershell');
  assert.equal(out.exit_code, null);
  assert.equal(out.output, 'hi');
});

test('run_command refuses alt-screen sessions without writing', async () => {
  const { tools, shell } = setup({ altScreen: true });
  const res = await tools.get('run_command')({ session: SESSION, command: 'echo nope' });
  assert.equal(res.isError, true);
  assert.equal(json(res).error_code, 'ALT_SCREEN');
  assert.deepEqual(shell.state.sends, []);
});

test('read_screen rejects conflicting view and scrollback values without reading', async () => {
  const { tools, bridge } = setup();
  const res = await tools.get('read_screen')({ session: SESSION, view: 'tail', scrollback: true });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /conflicts with scrollback/);
  assert.equal(bridge.lastSnapshotParams, undefined);
});

test('read_screen forwards view=tail with scrollback=false', async () => {
  const { tools, bridge } = setup();
  const res = await tools.get('read_screen')({ session: SESSION, view: 'tail' });
  assert.equal(res.isError, undefined);
  assert.deepEqual(bridge.lastSnapshotParams, { scrollback: false, view: 'tail' });
});

test('read_screen max_lines keeps the newest lines and marks the result truncated', async () => {
  const { tools, shell } = setup();
  for (let i = 1; i <= 10; i++) shell.state.logical.push('L' + i);
  const res = await tools.get('read_screen')({ session: SESSION, max_lines: 4 });
  assert.equal(res.isError, undefined);
  const out = res.content[0].text;
  assert.match(out, /truncated=true/);
  assert.match(out, /truncated_reason=MAX_LINES/);
  assert.match(out, /max_lines=4/);
  const body = out.split('\n---\n')[1];
  const lines = body.split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[lines.length - 1].includes('[root@fake ~]#'), true);
});

test('read_screen max_bytes keeps a UTF-8-safe tail and marks truncation', async () => {
  const { tools, shell } = setup();
  shell.state.logical.push('开头-' + '中'.repeat(40), 'tail-marker');
  const res = await tools.get('read_screen')({ session: SESSION, max_bytes: 60 });
  assert.equal(res.isError, undefined);
  const out = res.content[0].text;
  assert.match(out, /truncated=true/);
  assert.match(out, /truncated_reason=MAX_BYTES/);
  assert.match(out, /max_bytes=60/);
  const body = out.split('\n---\n')[1];
  assert.ok(Buffer.byteLength(body, 'utf8') <= 60, String(Buffer.byteLength(body, 'utf8')));
  assert.equal(body.includes('tail-marker'), true);
  assert.equal(body.includes('开头-'), false);
  assert.equal(body.endsWith('[root@fake ~]# '), true);
  assert.equal(body.includes('\ufffd'), false);
});

test('send_input actions keep text/key boundaries and are validated before sending', async () => {
  const { tools, bridge } = setup();
  const actions = [
    { type: 'text', text: 'ab' },
    { type: 'key', key: 'enter' },
    { type: 'text', text: 'cd' },
  ];
  const ok = await tools.get('send_input')({ session: SESSION, actions });
  assert.equal(ok.isError, undefined);
  assert.match(ok.content[0].text, /Sent 3 action/);
  assert.deepEqual(bridge.lastActions, actions);

  const before = bridge.lastActions;
  const badKey = await tools.get('send_input')({ session: SESSION, actions: [{ type: 'key', key: 'nope' }] });
  assert.equal(badKey.isError, true);
  assert.equal(bridge.lastActions, before);

  const mixed = await tools.get('send_input')({ session: SESSION, text: 'x', actions: [{ type: 'text', text: 'y' }] });
  assert.equal(mixed.isError, true);
  assert.match(mixed.content[0].text, /mutually exclusive/);
  assert.equal(bridge.lastActions, before);

  const empty = await tools.get('send_input')({ session: SESSION, actions: [] });
  assert.equal(empty.isError, true);
});

test('run_command timeout defaults to report (no Ctrl+C)', async () => {
  const { tools, shell } = setup();
  const res = await tools.get('run_command')({ session: SESSION, command: 'hang', timeout_ms: 500 });
  assert.equal(res.isError, true);
  const out = json(res);
  assert.equal(out.timed_out, true);
  assert.equal(out.interrupted, false);
  assert.equal(out.delivery, 'dispatched');
  assert.equal(shell.state.interrupts, 0);
});

test('run_command honours on_timeout=interrupt', async () => {
  const { tools, shell } = setup();
  const res = await tools.get('run_command')({ session: SESSION, command: 'hang', timeout_ms: 500, on_timeout: 'interrupt' });
  const out = json(res);
  assert.equal(out.timed_out, true);
  assert.equal(out.interrupted, true);
  assert.equal(shell.state.interrupts, 1);
});

test('single-writer errors from the bridge are surfaced verbatim', async () => {
  const { tools, bridge } = setup();
  bridge.failNext = 'SESSION_BUSY: another client is running a command in this session.';
  const busy = await tools.get('run_command')({ session: SESSION, command: 'echo x' });
  assert.equal(busy.isError, true);
  assert.match(busy.content[0].text, /SESSION_BUSY/);

  bridge.failNext = 'RUN_UNCERTAIN: the previous run ended without a confirmed result.';
  const typed = await tools.get('send_input')({ session: SESSION, text: 'x' });
  assert.equal(typed.isError, true);
  assert.match(typed.content[0].text, /RUN_UNCERTAIN/);
});

test('named keys: esc works, literal-looking tokens and inherited names are rejected (R7)', async () => {
  const { tools } = setup();
  const esc = await tools.get('send_input')({ session: SESSION, keys: ['esc'] });
  assert.equal(esc.isError, undefined);

  for (const bad of [':q', 'constructor', 'toString', 'nope']) {
    const res = await tools.get('send_input')({ session: SESSION, keys: [bad] });
    assert.equal(res.isError, true, `"${bad}" must be rejected`);
    assert.match(res.content[0].text, /unknown key/);
  }

  // The documented two-step vim flow: esc, then text ":q" + enter.
  const quit = await tools.get('send_input')({ session: SESSION, text: ':q', keys: ['enter'] });
  assert.equal(quit.isError, undefined);
});

test('wait_for rejects invalid patterns without touching the session', async () => {
  const { tools } = setup();
  const bad = await tools.get('wait_for')({ session: SESSION, pattern: '(', timeout_ms: 500 });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /PATTERN_INVALID/);

  const empty = await tools.get('wait_for')({ session: SESSION, pattern: '', match_mode: 'literal', timeout_ms: 500 });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /PATTERN_INVALID/);
});

test('wait_for match_mode=literal searches for exact text instead of a regex', async () => {
  const { tools, shell } = setup();
  shell.state.logical.push('aab', 'a+b');
  const hit = json(await tools.get('wait_for')({ session: SESSION, pattern: 'a+b', match_mode: 'literal', timeout_ms: 500 }));
  assert.equal(hit.matched, true);
  assert.equal(hit.already_present, true);
  assert.equal(hit.match_mode, 'literal');
  assert.equal(hit.line, 'a+b');
});

test('list_sessions and wait_for still behave', async () => {
  const { tools } = setup();
  const list = await tools.get('list_sessions')({});
  assert.equal(list.isError, undefined);
  assert.match(list.content[0].text, new RegExp(SESSION));
  assert.match(list.content[0].text, /Bastion test session/);

  await tools.get('send_input')({ session: SESSION, text: 'echo typed', keys: ['enter'] });
  const wait = json(await tools.get('wait_for')({ session: SESSION, pattern: '^typed$', timeout_ms: 1000 }));
  assert.equal(wait.matched, true);
  assert.equal(wait.line, 'typed');

  const miss = json(await tools.get('wait_for')({ session: SESSION, pattern: 'NO_SUCH_XYZ', timeout_ms: 200 }));
  assert.equal(miss.timed_out, true);
});
