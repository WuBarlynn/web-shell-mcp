import test from 'node:test';
import assert from 'node:assert/strict';
import { redactTitle, redactUrl } from '../../packages/mcp-server/dist/redact.js';

test('http(s) urls keep scheme, host, port and path only', () => {
  assert.equal(redactUrl('https://bastion.example.com/terminal/session/42?token=abc#pane-2'), 'https://bastion.example.com/terminal/session/42');
  assert.equal(redactUrl('https://user:pass@host.example:8443/ui/?q=1'), 'https://host.example:8443/ui/');
  assert.equal(redactUrl('http://10.0.0.5:8080'), 'http://10.0.0.5:8080/');
});

test('opaque and non-web schemes are reduced to their scheme', () => {
  assert.equal(redactUrl('about:blank'), 'about:blank');
  assert.equal(redactUrl('about:srcdoc'), 'about:srcdoc');
  assert.equal(redactUrl('blob:https://host.example/uuid-123'), 'blob:');
  assert.equal(redactUrl('data:text/html;base64,AAAA'), 'data:');
  assert.equal(redactUrl('chrome-extension://abcdef/popup.html'), 'chrome-extension:');
  assert.equal(redactUrl('file:///Users/someone/secret.txt'), 'file:');
});

test('empty and unparsable values never leak the original text', () => {
  assert.equal(redactUrl(''), '');
  assert.equal(redactUrl(undefined), '');
  assert.equal(redactUrl('not a url at all'), '(unparsable url)');
  assert.equal(redactUrl('https://'), '(unparsable url)');
});

test('titles are collapsed and capped', () => {
  assert.equal(redactTitle('  Bastion\n\tSession  '), 'Bastion Session');
  const long = redactTitle('x'.repeat(300), 20);
  assert.equal(long.length, 20);
  assert.ok(long.endsWith('…'));
  assert.equal(redactTitle(undefined), '');
});
