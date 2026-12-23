// Guards the extension's authorization posture. Site access must stay opt-in:
// no statically injected scripts and no blanket host permissions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/extension/manifest.json'), 'utf8'));

test('no content scripts are registered statically', () => {
  assert.equal(manifest.content_scripts, undefined, 'content scripts must be registered dynamically per granted origin');
});

test('no blanket host permissions are requested up front', () => {
  assert.ok(!manifest.host_permissions || manifest.host_permissions.length === 0, 'host_permissions must stay empty');
  assert.deepEqual(manifest.optional_host_permissions, ['<all_urls>']);
});

test('the permissions needed for dynamic registration are present', () => {
  assert.ok(manifest.permissions.includes('scripting'));
  assert.ok(manifest.permissions.includes('storage'));
  assert.ok(manifest.permissions.includes('activeTab'), 'activeTab lets the popup read the current origin without broad access');
});

test('the bridge still runs as a module service worker', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'dist/background.js');
});
