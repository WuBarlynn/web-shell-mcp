// Guards the extension's injection posture: every http/https frame is scanned
// automatically, with static MAIN-world and isolated-world content scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/extension/manifest.json'), 'utf8'));

test('content scripts are injected statically into every http/https frame', () => {
  assert.ok(Array.isArray(manifest.content_scripts), 'content_scripts must be declared in the manifest');
  assert.equal(manifest.content_scripts.length, 2);
  const matches = ['http://*/*', 'https://*/*'];
  const hook = manifest.content_scripts.find((c) => c.js.includes('dist/page-hook.js'));
  const content = manifest.content_scripts.find((c) => c.js.includes('dist/content.js'));
  assert.ok(hook, 'page hook entry missing');
  assert.ok(content, 'content script entry missing');
  for (const entry of [hook, content]) {
    assert.deepEqual(entry.matches, matches);
    assert.equal(entry.run_at, 'document_start');
    assert.equal(entry.all_frames, true);
    assert.equal(entry.match_origin_as_fallback, true);
  }
  assert.equal(hook.world, 'MAIN');
  assert.notEqual(content.world, 'MAIN');
});

test('broad host access is declared without an optional per-site flow', () => {
  assert.deepEqual(manifest.host_permissions, ['http://*/*', 'https://*/*']);
  assert.equal(manifest.optional_host_permissions, undefined);
});

test('storage, activeTab and legacy script cleanup permissions are present', () => {
  assert.ok(manifest.permissions.includes('storage'));
  // activeTab lets the popup read the active tab URL even when Edge restricts
  // the extension's site access setting.
  assert.ok(manifest.permissions.includes('activeTab'));
  // scripting is only needed to unregister scripts registered by older versions.
  assert.ok(manifest.permissions.includes('scripting'));
});

test('the bridge still runs as a module service worker', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'dist/background.js');
});
