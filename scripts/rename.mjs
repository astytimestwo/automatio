// Renames the product. The working name lives in packages/protocol/src/brand.ts; package
// names and import specifiers are the only other places it appears, and this script
// rewrites those too.
//
//   npm run rename -- newname
//
// Run it on a clean working tree, then: npm install && npm run build && npm test
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const from = 'selfheal';
const to = process.argv[2];
if (!to || !/^[a-z][a-z0-9-]*$/.test(to)) {
  console.error('Usage: npm run rename -- <newname>   (lowercase letters, digits and dashes)');
  process.exit(1);
}
const upper = (name) => name.replace(/-/g, '_').toUpperCase();
const skip = new Set(['node_modules', 'dist', '.git', '.chaos', 'results', 'package-lock.json']);
const extensions = /[.](ts|tsx|mjs|js|json|md|css|html)$|^[.]gitignore$/;
let changed = 0;
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const file = join(dir, name);
    if (statSync(file).isDirectory()) walk(file);
    else if (extensions.test(name)) {
      const before = readFileSync(file, 'utf8');
      const after = before.split(upper(from)).join(upper(to)).split(from).join(to);
      if (after !== before) {
        writeFileSync(file, after);
        changed += 1;
      }
    }
    // Files named after the product (the CLI launchers) are renamed too.
    if (name.includes(from)) renameSync(file, join(dir, name.split(from).join(to)));
  }
};
walk(root);
console.log(`Renamed ${from} to ${to} in ${changed} files. Delete node_modules and package-lock.json, then run: npm install && npm run build && npm test`);
