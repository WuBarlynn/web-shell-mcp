// Packages release artifacts into dist-release/:
//   - web-shell-mcp-extension-v<ver>.zip  (load-unpacked browser extension)
//   - web-shell-mcp-server-v<ver>.zip     (self-contained MCP server, deps bundled)
//   - SHA256SUMS.txt
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist-release');
const serverPkg = JSON.parse(fs.readFileSync(path.join(root, 'packages/mcp-server/package.json'), 'utf8'));
const version = serverPkg.version;

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. extension zip
const extDir = path.join(root, 'packages/extension');
const expectedEntries = ['background.js', 'content.js', 'options.js', 'page-hook.js', 'popup.js'];
const extJs = fs
  .readdirSync(path.join(extDir, 'dist'))
  .filter((f) => f.endsWith('.js'))
  .sort();
if (JSON.stringify(extJs) !== JSON.stringify(expectedEntries)) {
  throw new Error(`unexpected extension dist entries: ${extJs.join(', ')}`);
}
const extZip = path.join(outDir, `web-shell-mcp-extension-v${version}.zip`);
execFileSync('zip', ['-rq', extZip, 'manifest.json', 'popup.html', 'options.html', 'dist', 'icons', '-x', '*.DS_Store'], { cwd: extDir });
console.log('built', path.basename(extZip));

// 2. self-contained server zip
// Refuse to ship stale compiled files whose source no longer exists (for
// example an old regex-worker.js left behind by a previous build).
const serverDist = path.join(root, 'packages/mcp-server/dist');
const serverSrc = path.join(root, 'packages/mcp-server/src');
for (const file of fs.readdirSync(serverDist, { recursive: true })) {
  if (typeof file !== 'string' || !file.endsWith('.js')) continue;
  const source = path.join(serverSrc, file.replace(/\.js$/, '.ts'));
  if (!fs.existsSync(source)) {
    throw new Error(`stale compiled file without a source: dist/${file}`);
  }
}
const bundleName = `web-shell-mcp-server-v${version}`;
const stage = path.join(outDir, bundleName);
fs.mkdirSync(stage, { recursive: true });
fs.cpSync(path.join(root, 'packages/mcp-server/dist'), path.join(stage, 'dist'), { recursive: true });
const pkg = {
  name: 'web-shell-mcp',
  version,
  type: 'module',
  bin: { 'web-shell-mcp': 'dist/index.js' },
  scripts: { start: 'node dist/index.js' },
  engines: { node: '>=20' },
  license: 'MIT',
  dependencies: serverPkg.dependencies,
};
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
fs.writeFileSync(
  path.join(stage, 'README.txt'),
  [
    `Web Shell MCP server v${version}`,
    '',
    'stdio MCP server. Run:',
    `  node ${bundleName}/dist/index.js`,
    '',
    'MCP client config example:',
    '{',
    '  "mcpServers": {',
    '    "web-shell": {',
    '      "command": "node",',
    `      "args": ["/absolute/path/to/${bundleName}/dist/index.js"]`,
    '    }',
    '  }',
    '}',
    '',
    'On first run it creates ~/.web-shell-mcp/config.json (port + token).',
    'Paste them into the extension popup settings (or options page).',
    '',
  ].join('\n')
);
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
execFileSync(npmCmd, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: stage, stdio: 'inherit' });
const srvZip = path.join(outDir, `${bundleName}.zip`);
execFileSync('zip', ['-rq', srvZip, bundleName, '-x', '*.DS_Store'], { cwd: outDir });
fs.rmSync(stage, { recursive: true, force: true });
console.log('built', path.basename(srvZip));

// 3. checksums
const assets = [extZip, srvZip].map((p) => path.basename(p));
const sums = assets
  .map((name) => {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(outDir, name))).digest('hex');
    return `${hash}  ${name}`;
  })
  .join('\n');
fs.writeFileSync(path.join(outDir, 'SHA256SUMS.txt'), sums + '\n');
console.log('built SHA256SUMS.txt');
for (const name of assets) {
  const kb = (fs.statSync(path.join(outDir, name)).size / 1024).toFixed(0);
  console.log(`  ${name}  ${kb} KB`);
}
