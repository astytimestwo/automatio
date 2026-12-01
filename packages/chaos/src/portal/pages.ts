import { ACCOUNT, BRAND_NAME, type BillingSettings, INVOICES, type Invoice, invoiceTotal, money } from './data.ts';
import { type VNode, h } from './vnode.ts';

export type PageId = 'login' | 'dashboard' | 'invoices' | 'invoice' | 'pay' | 'paid' | 'settings' | 'simple';

export interface PageDoc {
  id: PageId;
  title: string;
  body: VNode;
  css: string;
}

export interface PageContext {
  settings: BillingSettings;
  flash: string | null;
  error: string | null;
}

const NAV: Array<{ href: string; label: string; page: PageId | null }> = [
  { href: '/dashboard', label: 'Dashboard', page: 'dashboard' },
  { href: '/invoices', label: 'Invoices', page: 'invoices' },
  { href: '/payments', label: 'Payments', page: null },
  { href: '/customers', label: 'Customers', page: null },
  { href: '/settings', label: 'Settings', page: 'settings' },
];

function brand(): VNode {
  const head = BRAND_NAME.slice(0, 5);
  const tail = BRAND_NAME.slice(5);
  return h('div', { class: 'brand' }, head, h('span', null, tail));
}

function shell(active: PageId, main: VNode[], flash: string | null): VNode {
  const activeNav = active === 'invoice' || active === 'pay' || active === 'paid' ? 'invoices' : active;
  return h(
    'body',
    null,
    h(
      'div',
      { class: 'app-shell' },
      h(
        'nav',
        { class: 'sidebar', 'aria-label': 'Main' },
        brand(),
        NAV.map((item) => h('a', { href: item.href, class: `nav-item${item.page === activeNav ? ' is-active' : ''}`, 'aria-current': item.page === activeNav ? 'page' : null }, item.label)),
        h('div', { class: 'sidebar-foot' }, ACCOUNT.company),
      ),
      h(
        'div',
        { class: 'workspace' },
        h(
          'header',
          { class: 'topbar' },
          h('div', { class: 'search' }, h('input', { type: 'search', placeholder: 'Search customers, invoices…', 'aria-label': 'Global search' })),
          h('div', { class: 'spacer' }),
          h('a', { href: '/help', class: 'btn btn-ghost' }, 'Help'),
          h('div', { class: 'user-chip' }, h('div', { class: 'avatar', 'aria-hidden': 'true' }, 'RC'), ACCOUNT.name),
          h('a', { href: '/logout', class: 'btn btn-ghost' }, 'Sign out'),
        ),
        h('main', { class: 'content', gt: 'main' }, flash ? h('div', { class: 'toast', role: 'status' }, flash) : null, main),
      ),
    ),
  );
}

function badge(status: Invoice['status']): VNode {
  return h('span', { class: `badge badge-${status.toLowerCase()}` }, status);
}

export function loginPage(context: PageContext): PageDoc {
  const body = h(
    'body',
    null,
    h(
      'main',
      { class: 'auth', gt: 'main' },
      h(
        'div',
        { class: 'auth-card' },
        brand(),
        h('h1', null, 'Sign in to your workspace'),
        context.error ? h('div', { class: 'alert alert-error', role: 'alert' }, context.error) : null,
        h(
          'form',
          { method: 'post', action: '/login', class: 'login-form', gt: 'login-form' },
          h('div', { class: 'field' }, h('label', { for: 'email' }, 'Work email'), h('input', { id: 'email', name: 'email', type: 'email', autocomplete: 'username', required: true, 'data-testid': 'login-email' })),
          h('div', { class: 'field' }, h('label', { for: 'password' }, 'Password'), h('input', { id: 'password', name: 'password', type: 'password', autocomplete: 'current-password', required: true, 'data-testid': 'login-password' })),
          h('div', { class: 'row' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'remember' }), 'Keep me signed in'), h('a', { href: '/forgot' }, 'Forgot password?')),
          h('button', { type: 'submit', class: 'btn btn-primary login-submit', 'data-testid': 'login-submit' }, 'Sign in'),
        ),
        h('p', { class: 'muted', style: 'margin-top:16px' }, `New to ${BRAND_NAME}? `, h('a', { href: '/signup' }, 'Create an account')),
      ),
    ),
  );
  return { id: 'login', title: `Sign in · ${BRAND_NAME}`, body, css: '' };
}

export function dashboardPage(context: PageContext): PageDoc {
  const open = INVOICES.filter((invoice) => invoice.status === 'Open' || invoice.status === 'Overdue');
  const overdue = INVOICES.filter((invoice) => invoice.status === 'Overdue');
  const paid = INVOICES.filter((invoice) => invoice.status === 'Paid');
  const sum = (list: Invoice[]) => money(list.reduce((total, invoice) => total + invoiceTotal(invoice), 0));
  const main = [
    h('div', { class: 'page-head' }, h('div', { class: 'page-title-row' }, h('h1', null, 'Dashboard')), h('div', { class: 'head-actions' }, h('a', { href: '/invoices/new', class: 'btn btn-primary' }, 'New invoice'))),
    h(
      'div',
      { class: 'kpis' },
      h('div', { class: 'card kpi' }, h('div', { class: 'label' }, 'Outstanding'), h('div', { class: 'value' }, sum(open))),
      h('div', { class: 'card kpi' }, h('div', { class: 'label' }, 'Overdue'), h('div', { class: 'value' }, sum(overdue))),
      h('div', { class: 'card kpi' }, h('div', { class: 'label' }, 'Paid, last 60 days'), h('div', { class: 'value' }, sum(paid))),
    ),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Needs attention'),
      h(
        'ul',
        { class: 'activity' },
        open.map((invoice) => h('li', null, h('a', { href: `/invoices/${invoice.number}` }, invoice.number), ` · ${invoice.customer} · ${money(invoiceTotal(invoice))} · due ${invoice.due} `, badge(invoice.status))),
      ),
      h('p', { style: 'margin:12px 0 0' }, h('a', { href: '/invoices' }, 'View all invoices')),
    ),
  ];
  return { id: 'dashboard', title: `Dashboard · ${BRAND_NAME}`, body: shell('dashboard', main, context.flash), css: '' };
}

export const INVOICE_COLUMNS = ['Invoice', 'Customer', 'Issued', 'Due', 'Amount', 'Status'] as const;

export function invoicesPage(context: PageContext): PageDoc {
  const main = [
    h(
      'div',
      { class: 'page-head' },
      h('div', { class: 'page-title-row' }, h('h1', null, 'Invoices')),
      h('div', { class: 'head-actions' }, h('button', { type: 'button', class: 'btn btn-secondary', onclick: 'P.exportAll()' }, 'Export all'), h('a', { href: '/invoices/new', class: 'btn btn-primary' }, 'New invoice')),
    ),
    h(
      'div',
      { class: 'filters' },
      h('input', { type: 'search', placeholder: 'Search invoices', 'aria-label': 'Search invoices', style: 'max-width:260px' }),
      h('select', { 'aria-label': 'Status filter', style: 'max-width:160px' }, ['All statuses', 'Open', 'Overdue', 'Paid', 'Draft'].map((label) => h('option', null, label))),
    ),
    h(
      'table',
      { class: 'data-table invoice-table', gt: 'invoice-table' },
      h('thead', null, h('tr', null, INVOICE_COLUMNS.map((column) => h('th', { class: column === 'Amount' ? 'num' : null, scope: 'col' }, column)))),
      h(
        'tbody',
        null,
        INVOICES.map((invoice) =>
          h(
            'tr',
            { gt: 'invoice-row' },
            h('td', null, h('a', { href: `/invoices/${invoice.number}` }, invoice.number)),
            h('td', null, invoice.customer),
            h('td', null, invoice.issued),
            h('td', null, invoice.due),
            h('td', { class: 'num' }, money(invoiceTotal(invoice))),
            h('td', null, badge(invoice.status)),
          ),
        ),
      ),
    ),
  ];
  return { id: 'invoices', title: `Invoices · ${BRAND_NAME}`, body: shell('invoices', main, context.flash), css: '' };
}

export function invoicePage(context: PageContext, invoice: Invoice): PageDoc {
  const id = invoice.number;
  const main = [
    h(
      'div',
      { class: 'page-head', gt: 'page-head' },
      h('div', { class: 'crumbs' }, h('a', { href: '/invoices' }, 'Invoices'), ` / ${id}`),
      h('div', { class: 'page-title-row' }, h('h1', null, `Invoice ${id}`), badge(invoice.status)),
      h(
        'div',
        { class: 'invoice-toolbar', gt: 'invoice-toolbar' },
        h('button', { type: 'button', class: 'btn btn-secondary btn-export', onclick: `P.exportInvoice('${id}')`, gt: 'export-button' }, 'Export Invoice'),
        h('button', { type: 'button', class: 'btn btn-ghost', onclick: `P.remind('${id}')` }, 'Send reminder'),
        h('a', { class: 'btn btn-primary', href: `/invoices/${id}/pay` }, 'Pay invoice'),
        h('button', { type: 'button', class: 'btn btn-danger-ghost', onclick: `P.voidInvoice('${id}')` }, 'Void'),
      ),
    ),
    h(
      'div',
      { class: 'grid-2' },
      h(
        'section',
        { class: 'card', gt: 'items-card' },
        h('h2', null, 'Line items'),
        h(
          'table',
          { class: 'line-items' },
          h('thead', null, h('tr', null, h('th', null, 'Description'), h('th', { class: 'num' }, 'Qty'), h('th', { class: 'num' }, 'Unit price'), h('th', { class: 'num' }, 'Amount'))),
          h('tbody', null, invoice.items.map((item) => h('tr', null, h('td', null, item.description), h('td', { class: 'num' }, item.quantity), h('td', { class: 'num' }, money(item.unitPrice)), h('td', { class: 'num' }, money(item.quantity * item.unitPrice))))),
        ),
        h('div', { class: 'totals' }, h('span', null, 'Total due'), h('span', null, money(invoiceTotal(invoice)))),
        h('div', { class: 'card-foot', gt: 'summary-footer' }),
      ),
      h(
        'aside',
        { class: 'card', gt: 'side-card' },
        h('h2', null, 'Bill to'),
        h('dl', { class: 'dl' }, h('dt', null, 'Customer'), h('dd', null, invoice.customer), h('dt', null, 'Contact'), h('dd', null, invoice.contact), h('dt', null, 'Email'), h('dd', null, invoice.email), h('dt', null, 'Issued'), h('dd', null, invoice.issued), h('dt', null, 'Due'), h('dd', null, invoice.due)),
        h('h2', { style: 'margin-top:18px' }, 'Activity'),
        h('ul', { class: 'activity' }, h('li', null, `Invoice created · ${invoice.issued}`), h('li', null, `Sent to ${invoice.email}`), invoice.status === 'Overdue' ? h('li', null, 'Payment reminder sent') : null),
      ),
    ),
    h('div', { class: 'action-bar', gt: 'action-bar' }),
  ];
  return { id: 'invoice', title: `${id} · ${BRAND_NAME}`, body: shell('invoice', main, context.flash), css: '' };
}

export function payPage(context: PageContext, invoice: Invoice): PageDoc {
  const id = invoice.number;
  const main = [
    h('div', { class: 'page-head' }, h('div', { class: 'crumbs' }, h('a', { href: '/invoices' }, 'Invoices'), ' / ', h('a', { href: `/invoices/${id}` }, id), ' / Pay'), h('div', { class: 'page-title-row' }, h('h1', null, `Pay invoice ${id}`))),
    h(
      'section',
      { class: 'card pay-form' },
      h('p', null, `Amount due: `, h('strong', null, money(invoiceTotal(invoice))), ` to ${BRAND_NAME} on behalf of ${invoice.customer}.`),
      context.error ? h('div', { class: 'alert alert-error', role: 'alert' }, context.error) : null,
      h(
        'form',
        { method: 'post', action: `/invoices/${id}/pay`, gt: 'pay-form' },
        h('input', { type: 'hidden', name: 'captcha_token', value: '' }),
        h('div', { class: 'field' }, h('label', { for: 'card-name' }, 'Cardholder name'), h('input', { id: 'card-name', name: 'card_name', autocomplete: 'cc-name', required: true })),
        h('div', { class: 'field' }, h('label', { for: 'card-number' }, 'Card number'), h('input', { id: 'card-number', name: 'card_number', autocomplete: 'cc-number', inputmode: 'numeric', required: true })),
        h(
          'div',
          { class: 'form-grid' },
          h('div', { class: 'field' }, h('label', { for: 'card-expiry' }, 'Expiry (MM/YY)'), h('input', { id: 'card-expiry', name: 'card_expiry', autocomplete: 'cc-exp', required: true })),
          h('div', { class: 'field' }, h('label', { for: 'card-cvc' }, 'Security code'), h('input', { id: 'card-cvc', name: 'card_cvc', autocomplete: 'cc-csc', type: 'password', required: true })),
        ),
        h('div', { class: 'captcha-box', id: 'human-check', role: 'group', 'aria-label': 'Human verification (CAPTCHA)' }, h('input', { type: 'checkbox', id: 'not-a-robot', onclick: 'P.captcha(this)' }), h('label', { for: 'not-a-robot' }, "I'm not a robot"), h('div', { class: 'captcha-brand' }, 'mockCAPTCHA', h('br'), 'Privacy · Terms')),
        h('div', { class: 'form-actions' }, h('button', { type: 'submit', id: 'pay-now', class: 'btn btn-primary' }, 'Submit payment'), h('a', { href: `/invoices/${id}`, class: 'btn btn-ghost' }, 'Cancel')),
      ),
    ),
  ];
  return { id: 'pay', title: `Pay ${id} · ${BRAND_NAME}`, body: shell('pay', main, context.flash), css: '' };
}

export function paidPage(context: PageContext, invoice: Invoice): PageDoc {
  const main = [
    h('div', { class: 'page-head' }, h('div', { class: 'page-title-row' }, h('h1', null, 'Payment received'))),
    h('section', { class: 'card' }, h('p', { id: 'payment-confirmation', role: 'status' }, `Thank you. Your payment of ${money(invoiceTotal(invoice))} for ${invoice.number} was received.`), h('p', null, h('a', { href: '/invoices' }, 'Back to invoices'))),
  ];
  return { id: 'paid', title: `Payment received · ${BRAND_NAME}`, body: shell('paid', main, context.flash), css: '' };
}

export function settingsPage(context: PageContext): PageDoc {
  const settings = context.settings;
  const main = [
    h('div', { class: 'page-head' }, h('div', { class: 'page-title-row' }, h('h1', null, 'Billing settings'))),
    h(
      'section',
      { class: 'card' },
      h(
        'form',
        { method: 'post', action: '/settings', class: 'settings-form', gt: 'settings-form' },
        h('div', { class: 'field' }, h('label', { for: 'company' }, 'Company name'), h('input', { id: 'company', name: 'company', value: settings.company })),
        h('div', { class: 'field' }, h('label', { for: 'billing-email' }, 'Billing email'), h('input', { id: 'billing-email', name: 'billing_email', type: 'email', value: settings.billing_email }), h('div', { class: 'hint' }, 'Invoices and receipts are sent here.')),
        h(
          'div',
          { class: 'form-grid' },
          h('div', { class: 'field' }, h('label', { for: 'vat' }, 'VAT number'), h('input', { id: 'vat', name: 'vat', value: settings.vat })),
          h('div', { class: 'field' }, h('label', { for: 'po-prefix' }, 'Purchase order prefix'), h('input', { id: 'po-prefix', name: 'po_prefix', value: settings.po_prefix })),
        ),
        h('div', { class: 'field', style: 'max-width:220px' }, h('label', { for: 'currency' }, 'Invoice currency'), h('select', { id: 'currency', name: 'currency' }, ['USD', 'EUR', 'GBP'].map((code) => h('option', { value: code, selected: code === settings.currency }, code)))),
        h('div', { class: 'form-actions' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Save changes'), h('a', { href: '/dashboard', class: 'btn btn-ghost' }, 'Cancel')),
      ),
    ),
  ];
  return { id: 'settings', title: `Billing settings · ${BRAND_NAME}`, body: shell('settings', main, context.flash), css: '' };
}

export function simplePage(context: PageContext, title: string, text: string): PageDoc {
  const main = [h('div', { class: 'page-head' }, h('div', { class: 'page-title-row' }, h('h1', null, title))), h('section', { class: 'card' }, h('p', null, text), h('p', null, h('a', { href: '/dashboard' }, 'Back to the dashboard')))];
  return { id: 'simple', title: `${title} · ${BRAND_NAME}`, body: shell('simple', main, context.flash), css: '' };
}
