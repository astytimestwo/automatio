// UI check (uses the word-matching TEST adapter, never a model): runs the real "demo" command and walks the recorded sequence with a stand-in model.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chromiumLaunchOptions } from '@selfheal/chaos';

const env = { ...process.env, SELFHEAL_PROVIDER: 'command', SELFHEAL_PROVIDER_INPUT: 'json', SELFHEAL_PROVIDER_COMMAND: 'node packages/chaos/dist/dev/heuristic-cli.js', HEURISTIC_DELAY_MS: '1200', NODE_NO_WARNINGS: '1' };
const demo = spawn(process.execPath, ['packages/chaos/dist/cli.js', 'demo', '--portal-port', '4117', '--debugger-port', '4617'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
let out = '';
demo.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
const t0 = Date.now();
while (!/Watch the run:\s+(\S+)/.test(out)) { if (Date.now() - t0 > 20000) throw new Error('demo did not start: ' + out); await new Promise((r) => setTimeout(r, 100)); }
const debuggerUrl = /Watch the run:\s+(\S+)/.exec(out)![1]!;
const demoUrl = /Break the portal:\s+(\S+)/.exec(out)![1]!;
console.log(out.trim().split('\n').slice(0, 4).join(' | '));
const browser = await chromium.launch(chromiumLaunchOptions());
try {
  const editor = await browser.newPage({ viewport: { width: 1400, height: 800 } });
  await editor.goto(demoUrl);
  await editor.waitForFunction(() => (document.getElementById('html') as HTMLTextAreaElement).value.length > 100);
  await editor.click('#preset');
  await editor.waitForFunction(() => !(document.getElementById('html') as HTMLTextAreaElement).value.includes('invoice-toolbar'));
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.goto(debuggerUrl);
  await page.locator('.controls .btn-primary:not([disabled])').waitFor();
  const st = () => page.evaluate(() => { const s = (window as any).__debuggerState(); return { steps: s.run.steps.filter(Boolean).map((x: any) => `${x.intent}:${x.status}`), finished: s.run.finished, running: s.session?.running, cache: s.run.cacheChanges.map((c: any) => `${c.change}:${c.key}`), output: s.run.output?.ok ?? null, stdio: s.stdio.slice(-3).map((l: any) => l.line) }; });
  const until = async (what: string, test: (s: Awaited<ReturnType<typeof st>>) => boolean, timeout = 90000) => { const t = Date.now(); for (;;) { const s = await st(); if (test(s)) return s; if (Date.now() - t > timeout) throw new Error(`timeout: ${what} ${JSON.stringify(s)}`); await page.waitForTimeout(50); } };
  for (const take of [1, 2]) {
    await page.keyboard.press('r');
    await until('healing', (s) => s.steps.some((x) => x.endsWith(':healing')));
    await page.waitForTimeout(600);
    if (take === 1) await page.screenshot({ path: '.chaos/shots/30-demo-healing.png' });
    const done = await until('finished', (s) => s.finished !== null);
    await page.waitForTimeout(400);
    if (take === 1) {
      await page.screenshot({ path: '.chaos/shots/31-demo-finished.png' });
      await page.keyboard.press('4'); await page.waitForTimeout(400);
      await page.screenshot({ path: '.chaos/shots/32-demo-cache.png' });
      await page.keyboard.press('3'); await page.waitForTimeout(300);
      await page.screenshot({ path: '.chaos/shots/33-demo-output.png' });
    }
    console.log(`take ${take}:`, done.finished.status, '|', done.finished.summary, '| healed steps:', done.steps.filter((x) => x.endsWith(':healed')).join(', '), '| cache:', done.cache.join(', '), '| output valid:', done.output);
    await until('script exit', (s) => !s.running);
    // Reset from the demo page, break it again, and repeat the take.
    await editor.click('#reset');
    await editor.waitForFunction(() => (document.getElementById('html') as HTMLTextAreaElement).value.includes('invoice-toolbar'));
    console.log('  after reset: cache file exists =', existsSync('.selfheal/export-invoice.json'));
    await editor.click('#preset');
    await editor.waitForFunction(() => !(document.getElementById('html') as HTMLTextAreaElement).value.includes('invoice-toolbar'));
  }
} finally {
  await browser.close();
  demo.kill('SIGINT');
}
const reset = spawn(process.execPath, ['packages/chaos/dist/cli.js', 'reset', '--portal-port', '4117'], { stdio: 'inherit' });
await new Promise((r) => reset.on('close', r));
process.exit(0);
