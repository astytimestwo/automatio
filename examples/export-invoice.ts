// Sign in to the mock billing portal, read the invoice list and export one invoice.
//
//   npm run portal            (in another terminal: serves the portal on http://localhost:4100)
//   node examples/export-invoice.ts
//
// Set GEMINI_API_KEY to let failing steps heal. Without it the script behaves like plain Playwright.
import { ACCOUNT, EXPORT_TARGET, exportInvoice, readInvoices, signIn, chromiumLaunchOptions } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';

const baseUrl = process.env.PORTAL_URL ?? 'http://localhost:4100';
const password = process.env.PORTAL_PASSWORD ?? ACCOUNT.password;

const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const h = await selfheal(page, { workflow: 'export-invoice' });

try {
  await signIn(h, baseUrl, { email: ACCOUNT.email, password });
  const invoices = await readInvoices(h);
  await exportInvoice(h, EXPORT_TARGET);
  const run = await h.done();
  console.log(JSON.stringify({ status: run.status, heals: run.heals, llmCalls: run.llmCalls, costUsd: run.costUsd, invoices: invoices.length }, null, 2));
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
} finally {
  await browser.close();
}
