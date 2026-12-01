// Removes build output from every package.
import { rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const root = new URL('..', import.meta.url).pathname;
for (const dir of readdirSync(join(root, 'packages'))) {
  rmSync(join(root, 'packages', dir, 'dist'), { recursive: true, force: true });
  rmSync(join(root, 'packages', dir, 'tsconfig.tsbuildinfo'), { force: true });
}
