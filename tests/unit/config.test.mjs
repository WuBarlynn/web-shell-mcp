import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../packages/mcp-server/dist/config.js';

function withHome(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsm-cfg-'));
  const prev = process.env.HOME;
  process.env.HOME = dir;
  try {
    return fn(dir);
  } finally {
    process.env.HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('missing config is created with a default port and a strong token', () => {
  withHome((home) => {
    const { config, path: file } = loadConfig();
    assert.equal(config.port, 47653);
    assert.match(config.token, /^[0-9a-f]{48}$/);
    assert.equal(file, path.join(home, '.web-shell-mcp', 'config.json'));
    const stat = fs.statSync(file);
    assert.equal(stat.mode & 0o777, 0o600, 'config must be owner-only');
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    // A second load returns the same values and does not rewrite the file.
    const before = fs.readFileSync(file, 'utf8');
    const again = loadConfig();
    assert.deepEqual(again.config, config);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
});

test('a valid existing config is used as-is', () => {
  withHome((home) => {
    const dir = path.join(home, '.web-shell-mcp');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ port: 50001, token: 'abcdef0123456789abcdef' }));
    const { config } = loadConfig();
    assert.deepEqual(config, { port: 50001, token: 'abcdef0123456789abcdef' });
  });
});

test('corrupt JSON fails loudly and is not overwritten', () => {
  withHome((home) => {
    const dir = path.join(home, '.web-shell-mcp');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => loadConfig(), /not valid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  });
});

test('invalid port or token fails instead of minting a new token', () => {
  withHome((home) => {
    const dir = path.join(home, '.web-shell-mcp');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');

    fs.writeFileSync(file, JSON.stringify({ port: 99999, token: 'abcdef0123456789abcdef' }));
    assert.throws(() => loadConfig(), /invalid "port"/);

    fs.writeFileSync(file, JSON.stringify({ port: 47653, token: 'short' }));
    assert.throws(() => loadConfig(), /invalid "token"/);

    fs.writeFileSync(file, JSON.stringify([]));
    assert.throws(() => loadConfig(), /JSON object/);

    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 0, 'the file was not rewritten');
  });
});
