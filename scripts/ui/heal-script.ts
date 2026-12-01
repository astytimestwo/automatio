// UI check (uses the word-matching TEST adapter, never a model) script for looking at the debugger UI: runs a workflow with the word-matching TEST adapter.
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';
import { ACCOUNT, EXPORT_TARGET, chromiumLaunchOptions, exportInvoice, readInvoices, signIn } from '@selfheal/chaos';
import { HeuristicProvider } from '../../packages/chaos/dist/dev/heuristic.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const modelDelay = Number(process.env.DEV_MODEL_DELAY ?? '0');
const inner = new HeuristicProvider();
const provider = { name: inner.name, model: inner.model, heal: async (request: any) => { await sleep(modelDelay); return inner.heal(request); } };
const baseUrl = process.env.PORTAL_URL ?? 'http://localhost:4100';
const mode = process.env.DEV_MODE ?? 'export';
const [w, hgt] = (process.env.DEV_VIEWPORT ?? '1280x720').split('x').map(Number);

const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: w!, height: hgt! } });
const h = await selfheal(page, { workflow: mode === 'pay' ? 'pay-invoice' : 'export-invoice', provider, cache: { dir: process.env.DEV_CACHE_DIR ?? '.chaos/dev/ui-cache' }, trace: { dir: process.env.DEV_TRACE_DIR ?? '.chaos/dev/ui-traces' } });
try {
  await signIn(h, baseUrl, { email: ACCOUNT.email, password: ACCOUNT.password });
  if (mode === 'pay') {
    await h.goto(`${baseUrl}/invoices/${EXPORT_TARGET}`);
    await h.click('Pay invoice link', 'a[href$="/pay"]', { risk: 'low', expect: { url: /\/pay$/ } });
    await h.fill('Cardholder name field', '#card-name', 'Robin Castell');
    await h.fill('Card number field', '#card-number', '4242 4242 4242 4242', { secret: true });
    await h.fill('Expiry field', '#card-expiry', '12/29');
    await h.fill('Security code field', '#card-cvc', '123', { secret: true });
    await h.click('Submit payment button', '#pay-now', { expect: { url: /\/paid$/ } });
  } else {
    await readInvoices(h);
    await exportInvoice(h, EXPORT_TARGET);
  }
  await h.done();
} catch (error) {
  console.error(String((error as Error).message));
  process.exitCode = 1;
} finally {
  await browser.close();
}
