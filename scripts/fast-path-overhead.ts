// Measures what the wrapper adds on the fast path: the same steps with plain Playwright
// and with the library, against the unchanged mock portal. No model is involved.
//   node scripts/fast-path-overhead.ts
import { ACCOUNT, chromiumLaunchOptions, startPortal } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const portal = await startPortal();
const browser = await chromium.launch(chromiumLaunchOptions());
const rounds = Number(process.argv[2] ?? '5');

async function plain(): Promise<number> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, acceptDownloads: true });
  const page = await context.newPage();
  const started = performance.now();
  await page.goto(`${portal.url}/login`);
  await page.fill('#email', ACCOUNT.email);
  await page.fill('#password', ACCOUNT.password);
  await page.click('button.login-submit');
  await page.waitForURL(/dashboard/);
  await page.click('nav.sidebar a[href="/invoices"]');
  await page.waitForURL(/invoices$/);
  await page.click('table.invoice-table a:has-text("INV-1042")');
  await page.waitForURL(/INV-1042$/);
  const download = page.waitForEvent('download');
  await page.click('.invoice-toolbar button:has-text("Export Invoice")');
  await download;
  await page.click('nav.sidebar a[href="/settings"]');
  await page.waitForURL(/settings/);
  await page.getByLabel('Billing email', { exact: true }).fill('billing@castellmarsh.example');
  await page.getByLabel('VAT number', { exact: true }).fill('GB 284 7719 05');
  await page.selectOption('#currency', 'EUR');
  await page.click('form.settings-form button[type="submit"]');
  await page.getByRole('status').filter({ hasText: 'Settings saved' }).waitFor();
  const elapsed = performance.now() - started;
  await context.close();
  return elapsed;
}

async function wrapped(trace: boolean): Promise<number> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, acceptDownloads: true });
  const page = await context.newPage();
  const dir = mkdtempSync(join(tmpdir(), 'overhead-'));
  const started = performance.now();
  const h = await selfheal(page, { workflow: 'overhead', reporter: 'none', heal: 'off', cache: { dir: join(dir, 'cache') }, trace: { enabled: trace, dir: join(dir, 'traces') } });
  await h.goto(`${portal.url}/login`);
  await h.fill('Email field', '#email', ACCOUNT.email);
  await h.fill('Password field', '#password', ACCOUNT.password, { secret: true });
  await h.click('Sign in button', 'button.login-submit', { expect: { url: /dashboard/ } });
  await h.click('Invoices link', 'nav.sidebar a[href="/invoices"]', { expect: { url: /invoices$/ } });
  await h.click('Invoice link', 'table.invoice-table a:has-text("INV-1042")', { expect: { url: /INV-1042$/ } });
  await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });
  await h.click('Settings link', 'nav.sidebar a[href="/settings"]', { expect: { url: /settings/ } });
  await h.fill('Billing email field', { by: 'label', text: 'Billing email' }, 'billing@castellmarsh.example');
  await h.fill('VAT number field', { by: 'label', text: 'VAT number' }, 'GB 284 7719 05');
  await h.select('Currency', '#currency', 'EUR');
  await h.click('Save changes button', 'form.settings-form button[type="submit"]', { expect: { text: { in: { by: 'role', role: 'status' }, contains: 'Settings saved' } } });
  await h.done();
  const elapsed = performance.now() - started;
  await context.close();
  return elapsed;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
await plain();
await wrapped(false);
const results = { plain: [] as number[], wrapped: [] as number[], traced: [] as number[] };
for (let i = 0; i < rounds; i++) {
  portal.reset();
  results.plain.push(await plain());
  portal.reset();
  results.wrapped.push(await wrapped(false));
  portal.reset();
  results.traced.push(await wrapped(true));
}
const base = median(results.plain);
const steps = 12;
console.log(JSON.stringify({ rounds, steps, plainMs: Math.round(base), wrappedMs: Math.round(median(results.wrapped)), wrappedWithTraceMs: Math.round(median(results.traced)), overheadPerStepMs: Math.round((median(results.wrapped) - base) / steps), overheadPerStepWithTraceMs: Math.round((median(results.traced) - base) / steps) }));
await browser.close();
await portal.stop();
