// Bundles the debugger UI into dist/ui. esbuild is the only build tool involved.
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'dist', 'ui');
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(here, 'src', 'main.tsx')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: join(out, 'app.js'),
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: !process.argv.includes('--dev'),
  sourcemap: process.argv.includes('--dev') ? 'inline' : false,
  logLevel: 'warning',
});
cpSync(join(here, 'index.html'), join(out, 'index.html'));
// The fonts are inlined, so the UI and the single-file report load no font files.
const fonts = [
  ['Solder Sans', 400, 'SolderSans-Regular.woff2'],
  ['Solder Sans', 500, 'SolderSans-Medium.woff2'],
  ['Solder Mono', 400, 'SolderMono-Regular.woff2'],
  ['Solder Mono', 500, 'SolderMono-Medium.woff2'],
]
  .map(([family, weight, file]) => `@font-face { font-family: "${family}"; font-weight: ${weight}; font-style: normal; font-display: swap; src: url(data:font/woff2;base64,${readFileSync(join(here, 'src', 'fonts', file)).toString('base64')}) format("woff2"); }`)
  .join('\n');
writeFileSync(join(out, 'app.css'), `${fonts}\n${readFileSync(join(here, 'src', 'styles.css'), 'utf8')}`);
