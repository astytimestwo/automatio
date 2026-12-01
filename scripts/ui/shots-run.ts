// UI check (uses the word-matching TEST adapter, never a model): drives the debugger UI with Playwright and saves screenshots of each state.
import { chromium } from 'playwright';
import { rmSync } from 'node:fs';
import { startDebugger } from '@selfheal/debugger';
import { chromiumLaunchOptions, createChaosHook, scenarioById, startPortal } from '@selfheal/chaos';
import { HeuristicProvider } from '../../packages/chaos/dist/dev/heuristic.js';

const out = '.chaos/shots';
const only = process.argv[2] ?? 'all';
rmSync('.chaos/dev/ui-cache', { recursive: true, force: true });
rmSync('.chaos/dev/ui-traces', { recursive: true, force: true });
const portal = await startPortal({ mutations: scenarioById(19)!.mutations, seed: 1 });
const env = { PORTAL_URL: portal.url, DEV_MODEL_DELAY: '2500' };
const chaos = createChaosHook(process.cwd(), { provider: new HeuristicProvider(), outDir: '.chaos/dev/ui-chaos', concurrency: 2 });
const dbg = await startDebugger({ script: 'scripts/ui/heal-script.ts', port: 0, env, traceRoots: ['.chaos/dev/ui-traces'], cacheDirs: ['.chaos/dev/ui-cache'], chaos, beforeRun: () => portal.reset({ keepMutations: true }) });
const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors: string[] = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(String(e)));
const state = () => page.evaluate(() => { const s = (window as any).__debuggerState(); return { state: s.run.state, steps: s.run.steps.map((x: any) => x && x.status), finished: s.run.finished?.status ?? null, frames: s.frameCount, connected: s.connected, running: s.session?.running, board: s.scoreboard?.rows.filter((r: any) => r.state === 'done').length ?? 0, chaosRunning: s.session?.chaosRunning }; });
const until = async (what: string, test: (s: Awaited<ReturnType<typeof state>>) => boolean, timeout = 60000) => { const t0 = Date.now(); for (;;) { const s = await state(); if (test(s)) return s; if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}: ${JSON.stringify(s)}`); await page.waitForTimeout(50); } };
const shot = async (name: string) => { await page.screenshot({ path: `${out}/${name}.png` }); console.log('shot', name); };

await page.goto(dbg.url);
await until('connected', (s) => s.connected === true);
await page.waitForTimeout(300);
if (only === 'all' || only === 'run') {
  await shot('01-idle');
  await page.keyboard.press('r');
  await until('running', (s) => s.steps.length >= 3 && s.frames > 0);
  await shot('02-running');
  await until('healing', (s) => s.steps.includes('healing'));
  await page.waitForTimeout(900);
  await shot('03-healing');
  await until('healed', (s) => s.steps.includes('healed'));
  await page.waitForTimeout(250);
  await shot('04-healed');
  await until('finished', (s) => s.finished !== null);
  await page.waitForTimeout(500);
  await shot('05-finished-heal-tab');
  await page.keyboard.press('3');
  await page.waitForTimeout(200);
  await shot('06-finished-output');
  await page.keyboard.press('4');
  await page.waitForTimeout(400);
  await shot('07-finished-cache');
  await page.keyboard.press('1');
  await page.waitForTimeout(200);
  await shot('08-finished-timeline');
  await until('script exit', (s) => s.running === false);
  // Second run: warm cache, zero model calls.
  await page.keyboard.press('r');
  await until('finished warm', (s) => s.finished !== null && s.running === false, 60000);
  await page.waitForTimeout(400);
  await shot('09-warm-run');
}
if (only === 'all' || only === 'chaos') {
  await page.keyboard.press('c');
  await page.waitForTimeout(300);
  await shot('10-chaos-empty');
  await page.evaluate(() => (document.querySelector('.chaos .btn-primary') as HTMLButtonElement | null)?.removeAttribute('disabled'));
  // The Run suite button needs a model key; in this dev check the test adapter is driven directly.
  void chaos.run({ scenarios: [1, 5, 9, 13, 16, 20], seeds: [1, 7919] }, () => undefined, () => false);
  await page.waitForTimeout(500);
  await page.reload();
  await until('connected', (s) => s.connected === true);
  await page.keyboard.press('c');
  await until('chaos rows', (s) => s.board >= 2, 240000);
  await shot('11-chaos-running');
  await until('chaos done', (s) => s.board >= 12, 600000);
  await page.waitForTimeout(300);
  await shot('12-chaos-done');
}
console.log('console errors:', errors.length ? errors.join('\n') : 'none');
await browser.close();
await dbg.close();
await portal.stop();
process.exit(0);
