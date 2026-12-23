// Bundles each extension entry point into a self-contained IIFE at
// packages/extension/dist/<name>.js (Chrome 120, no runtime imports, no eval of
// fetched code). Type checking stays in `tsc --noEmit`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extDir = path.join(root, 'packages/extension');
const outDir = path.join(extDir, 'dist');
const entries = ['background', 'content', 'page-hook', 'popup', 'options'];

fs.rmSync(outDir, { recursive: true, force: true });

await esbuild.build({
  entryPoints: entries.map((name) => path.join(extDir, 'src', `${name}.ts`)),
  outdir: outDir,
  bundle: true,
  format: 'iife',
  target: 'chrome120',
  platform: 'browser',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'warning',
});

for (const name of entries) {
  if (!fs.existsSync(path.join(outDir, `${name}.js`))) {
    throw new Error(`missing bundle output for ${name}`);
  }
}
console.log(`bundled ${entries.length} extension entry points -> packages/extension/dist`);
