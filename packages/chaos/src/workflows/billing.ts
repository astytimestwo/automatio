import type { Session } from 'selfheal';
import { z } from 'zod';

/**
 * The workflows the examples and the chaos suite run against the mock portal.
 *
 * Their selectors are written the way people write them against a site they do not
 * control: a mix of ids, class names, structure, text and table positions. None of
 * them was chosen to be easy or hard for the healer.
 */
export const InvoiceRow = z.object({
  number: z.string().regex(/^INV-\d{4}$/, 'expected an invoice number like INV-1042').describe('Invoice number, like INV-1042'),
  customer: z.string().min(2).describe('Name of the customer the invoice was sent to'),
  issued: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected a date like 2026-11-02').describe('Date the invoice was issued'),
  due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected a date like 2026-12-02').describe('Date the payment is due'),
  amount: z.number().positive().describe('Total amount of the invoice'),
  status: z.enum(['Open', 'Paid', 'Overdue', 'Draft']).describe('Payment status'),
});
export const InvoiceList = z.array(InvoiceRow).min(1);
export type InvoiceList = z.infer<typeof InvoiceList>;

export interface Credentials {
  email: string;
  password: string;
}

export async function signIn(h: Session, baseUrl: string, credentials: Credentials): Promise<void> {
  await h.goto(`${baseUrl}/login`);
  await h.fill('Email field', '#email', credentials.email);
  await h.fill('Password field', '#password', credentials.password, { secret: true });
  await h.click('Sign in button', 'button.login-submit', { expect: { url: /\/dashboard/ } });
}

export async function readInvoices(h: Session): Promise<InvoiceList> {
  await h.click('Invoices link in the sidebar', 'nav.sidebar a[href="/invoices"]', { expect: { url: /\/invoices$/ } });
  return h.extract('Invoice table rows', InvoiceList, {
    rows: 'table.invoice-table tbody tr',
    fields: {
      number: 'td:nth-child(1) a',
      customer: 'td:nth-child(2)',
      issued: 'td:nth-child(3)',
      due: 'td:nth-child(4)',
      amount: { selector: 'td:nth-child(5)', parse: 'number' },
      status: 'td:nth-child(6)',
    },
  });
}

export async function exportInvoice(h: Session, number: string): Promise<void> {
  await h.click(`Link to invoice ${number}`, `table.invoice-table a:has-text("${number}")`, { expect: { url: new RegExp(`/invoices/${number}$`) } });
  await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });
}

export interface BillingUpdate {
  billingEmail: string;
  vat: string;
  currency: string;
}

export async function updateBillingSettings(h: Session, update: BillingUpdate): Promise<void> {
  await h.click('Settings link in the sidebar', 'nav.sidebar a[href="/settings"]', { expect: { url: /\/settings/ } });
  await h.fill('Billing email field', { by: 'label', text: 'Billing email' }, update.billingEmail);
  await h.fill('VAT number field', { by: 'label', text: 'VAT number' }, update.vat);
  await h.select('Invoice currency dropdown', '#currency', update.currency);
  await h.click('Save changes button', 'form.settings-form button[type="submit"]', { expect: { text: { in: { by: 'role', role: 'status' }, contains: 'Settings saved' } } });
}

export const EXPORT_TARGET = 'INV-1042';
export const BILLING_UPDATE: BillingUpdate = { billingEmail: 'billing@castellmarsh.example', vat: 'GB 284 7719 05', currency: 'EUR' };

/** Sign in, read the invoice list, open one invoice and export it. The demo workflow. */
export async function exportInvoiceWorkflow(h: Session, baseUrl: string, credentials: Credentials): Promise<InvoiceList> {
  await signIn(h, baseUrl, credentials);
  const invoices = await readInvoices(h);
  await exportInvoice(h, EXPORT_TARGET);
  return invoices;
}

/** The export workflow plus a settings update. The chaos suite runs this one. */
export async function billingOpsWorkflow(h: Session, baseUrl: string, credentials: Credentials): Promise<InvoiceList> {
  const invoices = await exportInvoiceWorkflow(h, baseUrl, credentials);
  await updateBillingSettings(h, BILLING_UPDATE);
  return invoices;
}
