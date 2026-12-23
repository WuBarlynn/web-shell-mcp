// Offline stand-in for a PowerShell session wrapping the real generated line.
// It parses the wrapper with the server's own parser so the tests cannot drift
// from the production format, and renders physical rows with soft-wrap metadata.
import { parsePowerShellCommand } from '../../../packages/mcp-server/dist/command/profiles/powershell.js';

export function makeFakePowerShell(opts = {}) {
  const state = {
    columns: opts.columns ?? 80,
    rows: opts.rows ?? 24,
    history: opts.history ?? 500,
    prompt: opts.prompt ?? 'PS C:\\Users\\fake> ',
    logical: [],
    cur: '',
    altScreen: !!opts.altScreen,
    hanging: false,
    interrupts: 0,
    sends: [],
    executed: [],
    echoInput: opts.echoInput !== false,
    decodeBroken: false,
    holdEnd: 0,
    pendingEnd: null,
  };

  function append(text) {
    state.logical.push(text);
    if (state.logical.length > state.history) state.logical.splice(0, state.logical.length - state.history);
  }

  function currentLine() {
    return state.prompt + state.cur;
  }

  function physicalRows() {
    const out = [];
    for (const line of state.logical.concat([currentLine()])) {
      if (line === '') {
        out.push({ text: '', wrapped: false });
        continue;
      }
      for (let i = 0; i < line.length; i += state.columns) {
        out.push({ text: line.slice(i, i + state.columns), wrapped: i > 0 });
      }
    }
    return out;
  }

  function snapshot(view = {}) {
    if (state.pendingEnd && --state.holdEnd <= 0) {
      append(state.pendingEnd);
      state.pendingEnd = null;
    }
    const all = physicalRows();
    const shown = view.scrollback ? all : all.slice(-state.rows);
    const logical = [];
    for (const row of shown) {
      if (row.wrapped === true && logical.length) logical[logical.length - 1] += row.text;
      else logical.push(row.text);
    }
    while (logical.length && !logical[logical.length - 1].trim()) logical.pop();
    return {
      mode: 'instance',
      text: logical.join('\n'),
      lines: shown,
      cols: state.columns,
      rows: state.rows,
      altScreen: state.altScreen,
      cursor: null,
      screen: state.altScreen ? 'alternate' : 'normal',
    };
  }

  function finish(record) {
    if (state.holdEnd > 0) state.pendingEnd = record;
    else append(record);
  }

  function execute(typed) {
    const parsed = parsePowerShellCommand(typed);
    if (!parsed) {
      const plain = typed.trim();
      if (!plain) return;
      if (plain.startsWith('echo ')) append(plain.slice(5));
      else append('ran: ' + plain);
      return;
    }
    const { id, command } = parsed;
    if (state.decodeBroken) {
      append(`WSM:${id}:ERR:DECODE!`);
      return;
    }
    append(`WSM:${id}:B!`);
    if (command === 'hang') {
      state.hanging = true;
      return;
    }
    state.executed.push(command);
    if (command === 'throw') {
      append('boom');
      finish(`WSM:${id}:ERR:EXCEPTION!`);
      return;
    }
    let succeeded = true;
    let native = null;
    for (const line of command.split('\n')) {
      if (line.startsWith('echo ')) append(line.slice(5));
      else if (line === 'fail') {
        append('boom');
        succeeded = false;
      } else if (/^native -?\d+$/.test(line)) {
        native = Number(line.split(' ')[1]);
        append('native ran');
      } else if (line.trim()) append('ran: ' + line);
    }
    finish(`WSM:${id}:P:${succeeded ? 1 : 0}:${native === null ? '' : native}!`);
  }

  async function send(data) {
    state.sends.push(data);
    if (data === '\x03') {
      state.interrupts++;
      if (state.hanging) {
        state.hanging = false;
        append(currentLine() + '^C');
        state.cur = '';
      }
      return { ok: true, mode: 'core' };
    }
    for (const ch of data) {
      if (ch === '\r' || ch === '\n') {
        if (state.echoInput) append(currentLine());
        const typed = state.cur;
        state.cur = '';
        execute(typed);
      } else if (ch === '\x03') {
        state.interrupts++;
        state.hanging = false;
        append(currentLine() + '^C');
        state.cur = '';
      } else if (ch === '\x7f') {
        state.cur = state.cur.slice(0, -1);
      } else {
        state.cur += ch;
      }
    }
    return { ok: true, mode: 'core' };
  }

  return { state, snapshot, send, physicalRows };
}
