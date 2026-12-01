// The full workflow the chaos suite runs: sign in, read the invoice list, export one
// invoice, then update the billing settings.
//
//   npm run portal
//   node examples/billing-ops.ts
import { ACCOUNT, billingOpsWorkflow, chromiumLaunchOptions } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';

const baseUrl = process.env.PORTAL_URL ?? 'http://localhost:4100';

const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const h = await selfheal(page, { workflow: 'billing-ops' });

try {
  const invoices = await billingOpsWorkflow(h, baseUrl, { email: ACCOUNT.email, password: process.env.PORTAL_PASSWORD ?? ACCOUNT.password });
  const run = await h.done();
  console.log(`${invoices.length} invoices read. ${run.summary}`);
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
} finally {
  await browser.close();
}
