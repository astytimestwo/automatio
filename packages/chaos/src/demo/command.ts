import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDebugger } from '@selfheal/debugger';
import { BRAND, cacheFileName } from '@selfheal/protocol';
import { createChaosHook } from '../hook.ts';
import { startPortal } from '../portal/server.ts';

const DEMO_WORKFLOW = 'export-invoice';

function flag(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback;
}

function repoRoot(): string {
  // packages/chaos/dist/demo/command.js → repository root
  return resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');
}

function clearDemoCache(root: string): void {
  rmSync(join(root, BRAND.dir, cacheFileName(DEMO_WORKFLOW)), { force: true });
  rmSync(join(root, BRAND.dir, 'traces', `${DEMO_WORKFLOW}.rects.json`), { force: true });
}

/**
 * `demo` starts everything the recorded demo needs with one command: the portal
 * (with its editor page), the debugger, and the example script behind the Run button.
 * `reset` restores the portal and clears the demo's selector cache, so a take can be repeated.
 */
export async function demoCommand(command: string, args: string[]): Promise<void> {
  const root = repoRoot();
  const portalPort = Number(flag(args, 'portal-port', flag(args, 'port', '4100')));
  const portalUrl = `http://localhost:${portalPort}`;

  if (command === 'reset') {
    clearDemoCache(root);
    try {
      const response = await fetch(`${portalUrl}/__portal/reset?demo=1`, { method: 'POST' });
      console.log(response.ok ? `Portal at ${portalUrl} restored. Selector cache for "${DEMO_WORKFLOW}" cleared.` : `The portal answered ${response.status}. Selector cache cleared.`);
    } catch {
      console.log(`No portal is running at ${portalUrl}. Selector cache for "${DEMO_WORKFLOW}" cleared.`);
    }
    return;
  }

  const debuggerPort = Number(flag(args, 'debugger-port', '4600'));
  const portal = await startPortal({ port: portalPort, demo: true });
  const handle = await startDebugger({
    cwd: root,
    script: join(root, 'examples', 'export-invoice.ts'),
    port: debuggerPort,
    env: { PORTAL_URL: portal.url },
    chaos: createChaosHook(root),
    // Every run starts from a signed-out portal with an empty record, but keeps what was broken on camera.
    beforeRun: () => portal.reset({ keepMutations: true, keepEdits: true }),
  });
  portal.setDemoInfo({ debuggerUrl: handle.url, onReset: () => clearDemoCache(root) });

  const key = process.env.GEMINI_API_KEY ? 'set' : 'NOT SET: failing steps will not be healed';
  console.log(`Demo is up.

  1. Break the portal:   ${portal.url}/demo
  2. Watch the run:      ${handle.url}

  Script behind the Run button: examples/export-invoice.ts
  GEMINI_API_KEY: ${key}
  To repeat a take: press Reset on the demo page, or run "npm run demo:reset".
  Ctrl+C stops everything.`);
  const stop = () => void Promise.allSettled([handle.close(), portal.stop()]).then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await new Promise(() => undefined);
}
