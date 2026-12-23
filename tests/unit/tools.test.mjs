import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTools } from '../../packages/mcp-server/dist/tools.js';
import { makeFakeShell } from './support/fake-shell.mjs';

function setup(shellOpts = {}) {
  const shell = makeFakeShell({ columns: 40, ...shellOpts });
  const tools = new Map();
  const server = {
    registerTool(name, _schema, fn) {
      tools.set(name, fn);
    },
  };
  const bridge = {
    clientCount: 1,
    async listSessions() {
      return [
        {
          session: 'c1:0:t1',
          title: 'Bastion test session',
          url: 'https://bastion.example.com/#/terminal',
          cols: 40,
          rows: 24,
          mode: 'instance',
          altScreen: shell.state.altScreen,
          visible: true,
          browser: 1,
        },
      ];
    },
    async requestSession(session, method, params) {
      if (method === 'snapshot') return shell.snapshot({ scrollback: !!params.scrollback });
      if (method === 'input') return shell.send(params.data);
      throw new Error('unexpected method ' + method);
    },
  };
  registerTools(server, bridge);
  return { shell, tools };
}

const json = (result) => JSON.parse(result.content[0].text);

test('exactly the five documented tools are registered', () => {
  const { tools } = setup();
  assert.deepEqual([...tools.keys()].sort(), ['list_sessions', 'read_screen', 'run_command', 'send_input', 'wait_for']);
});

test('run_command returns structured JSON and completes a wrapped marker', async () => {
  const { tools, shell } = setup();
  const res = await tools.get('run_command')({ session: 'c1:0:t1', command: 'echo hello world' });
  assert.equal(res.isError, undefined);
  const out = json(res);
  assert.equal(out.ok, true);
  assert.equal(out.exit_code, 0);
  assert.equal(out.output, 'hello world');
  assert.equal(out.delivery, 'dispatched');
  assert.match(out.run_id, /^[0-9a-f]{32}$/);
  assert.equal(shell.state.sends.length, 1);
});

test('run_command propagates a split non-zero exit code (R2) through the tool layer', async () => {
  const { tools } = setup({ columns: 43 });
  const out = json(await tools.get('run_command')({ session: 'c1:0:t1', command: 'exit 123' }));
  assert.equal(out.exit_code, 123);
  assert.equal(out.timed_out, false);
});

test('run_command refuses alt-screen sessions without writing', async () => {
  const { tools, shell } = setup({ altScreen: true });
  const res = await tools.get('run_command')({ session: 'c1:0:t1', command: 'echo nope' });
  assert.equal(res.isError, true);
  assert.equal(json(res).error_code, 'ALT_SCREEN');
  assert.deepEqual(shell.state.sends, []);
});

test('run_command timeout defaults to report (no Ctrl+C)', async () => {
  const { tools, shell } = setup();
  const res = await tools.get('run_command')({ session: 'c1:0:t1', command: 'hang', timeout_ms: 500 });
  assert.equal(res.isError, true);
  const out = json(res);
  assert.equal(out.timed_out, true);
  assert.equal(out.interrupted, false);
  assert.equal(out.delivery, 'dispatched');
  assert.equal(shell.state.interrupts, 0);
});

test('run_command busy lock rejects a second run and send_input, read_screen stays available', async () => {
  const { tools, shell } = setup();
  const first = tools.get('run_command')({ session: 'c1:0:t1', command: 'hang', timeout_ms: 500 });
  // Let the dispatch happen, then probe the session while it is in flight.
  await new Promise((r) => setTimeout(r, 60));
  const second = await tools.get('run_command')({ session: 'c1:0:t1', command: 'echo x', timeout_ms: 500 });
  assert.equal(second.isError, true);
  assert.match(second.content[0].text, /SESSION_BUSY/);

  const typed = await tools.get('send_input')({ session: 'c1:0:t1', text: 'x' });
  assert.equal(typed.isError, true);
  assert.match(typed.content[0].text, /SESSION_BUSY/);

  const screen = await tools.get('read_screen')({ session: 'c1:0:t1' });
  assert.equal(screen.isError, undefined);

  const firstOut = json(await first);
  assert.equal(firstOut.timed_out, true);
  assert.equal(shell.state.interrupts, 0);
  await tools.get('send_input')({ session: 'c1:0:t1', keys: ['ctrl+c'] });
  const after = json(await tools.get('run_command')({ session: 'c1:0:t1', command: 'echo ok' }));
  assert.equal(after.output, 'ok');
});

test('named keys: esc works, literal-looking tokens and inherited names are rejected (R7)', async () => {
  const { tools } = setup();
  const esc = await tools.get('send_input')({ session: 'c1:0:t1', keys: ['esc'] });
  assert.equal(esc.isError, undefined);

  for (const bad of [':q', 'constructor', 'toString', 'nope']) {
    const res = await tools.get('send_input')({ session: 'c1:0:t1', keys: [bad] });
    assert.equal(res.isError, true, `"${bad}" must be rejected`);
    assert.match(res.content[0].text, /unknown key/);
  }

  // The documented two-step vim flow: esc, then text ":q" + enter.
  const quit = await tools.get('send_input')({ session: 'c1:0:t1', text: ':q', keys: ['enter'] });
  assert.equal(quit.isError, undefined);
});

test('list_sessions and wait_for still behave', async () => {
  const { tools } = setup();
  const list = await tools.get('list_sessions')({});
  assert.equal(list.isError, undefined);
  assert.match(list.content[0].text, /c1:0:t1/);
  assert.match(list.content[0].text, /Bastion test session/);

  await tools.get('send_input')({ session: 'c1:0:t1', text: 'echo typed', keys: ['enter'] });
  const wait = json(await tools.get('wait_for')({ session: 'c1:0:t1', pattern: '^typed$', timeout_ms: 1000 }));
  assert.equal(wait.matched, true);
  assert.equal(wait.line, 'typed');

  const miss = json(await tools.get('wait_for')({ session: 'c1:0:t1', pattern: 'NO_SUCH_XYZ', timeout_ms: 200 }));
  assert.equal(miss.timed_out, true);
});
