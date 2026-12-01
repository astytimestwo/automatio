// Pay an invoice on the mock portal. This script cannot finish on its own, by design:
//
//   - the payment page shows a CAPTCHA, which is never solved automatically;
//   - "Submit payment" is a high-risk step that waits for a human.
//
// Run it under the debugger, solve the CAPTCHA in the live view, and hand control back:
//
//   npm run portal
//   npx selfheal debug examples/pay-invoice.ts
//
// Run it without the debugger and it fails at the first gate with a clear message.
import { ACCOUNT, EXPORT_TARGET, chromiumLaunchOptions, signIn } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';

const baseUrl = process.env.PORTAL_URL ?? 'http://localhost:4100';
const [width, height] = (process.env.VIEWPORT ?? '1280x720').split('x').map(Number);

const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: width ?? 1280, height: height ?? 720 } });
const h = await selfheal(page, { workflow: 'pay-invoice' });

try {
  await signIn(h, baseUrl, { email: ACCOUNT.email, password: process.env.PORTAL_PASSWORD ?? ACCOUNT.password });
  await h.goto(`${baseUrl}/invoices/${EXPORT_TARGET}`);
  // "Pay invoice" only opens the payment form. The name matches the risk pattern for "pay",
  // so the author says explicitly that this click is harmless.
  await h.click('Pay invoice link', 'a.btn-primary[href$="/pay"]', { risk: 'low', expect: { url: /\/pay$/ } });
  await h.fill('Cardholder name field', '#card-name', 'Robin Castell');
  await h.fill('Card number field', '#card-number', process.env.CARD_NUMBER ?? '4242 4242 4242 4242', { secret: true });
  await h.fill('Expiry field', '#card-expiry', '12/29');
  await h.fill('Security code field', '#card-cvc', process.env.CARD_CVC ?? '123', { secret: true });
  await h.click('Submit payment button', '#pay-now', { risk: 'high', expect: { url: /\/paid$/ } });
  const run = await h.done();
  console.log(run.summary);
} catch (error) {
  console.error(String(error instanceof Error ? error.message : error));
  process.exitCode = 1;
} finally {
  await browser.close();
}
