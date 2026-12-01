// UI check (uses the word-matching TEST adapter, never a model): screenshots of the takeover states and the chaos view.
import { chromium } from 'playwright';
import { startDebugger } from '@selfheal/debugger';
import { chromiumLaunchOptions, createChaosHook, startPortal } from '@selfheal/chaos';
import { HeuristicProvider } from '../../packages/chaos/dist/dev/heuristic.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const out = '.chaos/shots';
const mode = process.argv[2] ?? 'all';
const portal = await startPortal();
const dir = mkdtempSync(join(tmpdir(), 'shots-'));
const chaos = createChaosHook(process.cwd(), { provider: new HeuristicProvider(), outDir: '.chaos/dev/ui-chaos', concurrency: 2 });
const dbg = await startDebugger({ cwd: dir, script: resolve('examples/pay-invoice.ts'), port: 0, env: { PORTAL_URL: portal.url }, chaos });
const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const st = () => page.evaluate(() => { const s = (window as any).__debuggerState(); return { state: s.run.state, detail: s.run.stateDetail, finished: s.run.finished?.status ?? null, connected: s.connected, board: s.scoreboard?.rows.filter((r: any) => r.state === 'done').length ?? 0 }; });
const until = async (what: string, test: (s: Awaited<ReturnType<typeof st>>) => boolean, timeout = 60000) => { const t0 = Date.now(); for (;;) { const s = await st(); if (test(s)) return s; if (Date.now() - t0 > timeout) throw new Error(`timeout: ${what} ${JSON.stringify(s)}`); await page.waitForTimeout(50); } };
const shot = async (name: string) => { await page.screenshot({ path: `${out}/${name}.png` }); console.log('shot', name); };
await page.goto(dbg.url);
await until('connected', (s) => s.connected);
await page.locator('.controls .btn-primary:not([disabled])').waitFor();
if (mode === 'all' || mode === 'takeover') {
  await page.keyboard.press('r');
  await until('gate 1', (s) => s.state === 'awaiting-human');
  await page.waitForTimeout(400);
  await shot('13-awaiting-human-captcha');
  await page.getByRole('button', { name: 'Hand Back' }).first().click();
  await until('gate 2', (s) => s.state === 'awaiting-human' && /Submit payment/.test(s.detail ?? ''));
  await page.waitForTimeout(400);
  await shot('14-awaiting-human-payment');
  await page.getByRole('button', { name: 'Abort' }).click();
  await until('ended', (s) => s.finished !== null);
  await page.waitForTimeout(300);
  await shot('15-aborted');
}
if (mode === 'all' || mode === 'chaos') {
  await page.locator('canvas').evaluate((c: HTMLElement) => c.blur());
  await page.keyboard.press('c');
  await page.waitForTimeout(300);
  await shot('10-chaos-empty');
  const run = chaos.run({ scenarios: [1, 5, 9, 13, 16, 20], seeds: [1, 7919] }, () => undefined, () => false);
  // The hook was started directly (the button needs a model key); reload so the UI picks up the board.
  for (;;) { await page.waitForTimeout(3000); await page.reload(); await until('connected', (s) => s.connected); await page.keyboard.press('c'); const s = await st(); if (s.board >= 3) break; }
  await shot('11-chaos-running');
  await run;
  await page.reload(); await until('connected', (s) => s.connected); await page.keyboard.press('c'); await page.waitForTimeout(400);
  await shot('12-chaos-done');
}
await browser.close(); await dbg.close(); await portal.stop(); process.exit(0);
