import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PORTAL_JS } from './client.ts';
import { ACCOUNT, type BillingSettings, DEFAULT_SETTINGS, INVOICES, findInvoice, invoiceTotal } from './data.ts';
import { type MutationSpec, applyMutations } from './mutations.ts';
import { type PageContext, type PageDoc, dashboardPage, invoicePage, invoicesPage, loginPage, paidPage, payPage, settingsPage, simplePage } from './pages.ts';
import { PORTAL_CSS } from './styles.ts';
import { type VNode, byGt, escapeText, h, isNode, raw, render } from './vnode.ts';

/** One entry in the portal's own record of what happened. Scoring reads this, never the engine's report. */
export interface TruthEntry {
  at: number;
  type: 'visit' | 'login' | 'login-failed' | 'logout' | 'export' | 'export-all' | 'remind' | 'void' | 'duplicate' | 'settings-save' | 'payment' | 'payment-rejected' | 'consent' | 'dismiss' | 'captcha' | 'act';
  path: string;
  detail: Record<string, unknown>;
}

interface PortalSession {
  loggedIn: boolean;
  flash: string | null;
  error: string | null;
  consent: string | null;
  dismissed: Set<string>;
  captchaToken: string | null;
}

export interface PortalOptions {
  mutations?: MutationSpec[];
  seed?: number;
  /** Serve the demo editor page at /demo. */
  demo?: boolean;
}

export interface PageSource {
  html: string;
  css: string;
}

/**
 * The fictional billing portal. It keeps server-side state, so it knows what
 * actually happened: which invoice was exported, what was saved, what was paid.
 */
export class Portal {
  private server: Server | null = null;
  private readonly sessions = new Map<string, PortalSession>();
  private truth: TruthEntry[] = [];
  private settings: BillingSettings = { ...DEFAULT_SETTINGS };
  private payments: Array<{ invoice: string; amount: number; cardName: string; last4: string }> = [];
  private mutations: MutationSpec[];
  private seed: number;
  private readonly demo: boolean;
  /** Hand-edited page sources from the demo editor, by path. */
  private readonly overrides = new Map<string, PageSource>();
  private demoInfo: { debuggerUrl: string | null; onReset: (() => void) | null } = { debuggerUrl: null, onReset: null };
  url = '';

  constructor(options: PortalOptions = {}) {
    this.mutations = options.mutations ?? [];
    this.seed = options.seed ?? 1;
    this.demo = options.demo ?? false;
  }

  // ---------------------------------------------------------------- lifecycle and state

  async start(port = 0, host = '127.0.0.1'): Promise<string> {
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        response.statusCode = 500;
        response.end(`portal error: ${String(error)}`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, resolve);
    });
    const address = this.server.address() as AddressInfo;
    this.url = `http://${host === '127.0.0.1' ? 'localhost' : host}:${address.port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Restores the portal to its initial state: data, sessions, the record of what happened, and hand edits. */
  reset(options: { keepMutations?: boolean; keepEdits?: boolean } = {}): void {
    this.sessions.clear();
    this.truth = [];
    this.settings = { ...DEFAULT_SETTINGS };
    this.payments = [];
    if (!options.keepEdits) this.overrides.clear();
    if (!options.keepMutations) this.mutations = [];
  }

  /** Links and callbacks for the demo page. */
  setDemoInfo(info: { debuggerUrl?: string | null; onReset?: (() => void) | null }): void {
    this.demoInfo = { debuggerUrl: info.debuggerUrl ?? this.demoInfo.debuggerUrl, onReset: info.onReset ?? this.demoInfo.onReset };
  }

  setMutations(mutations: MutationSpec[], seed: number): void {
    this.mutations = mutations;
    this.seed = seed;
    this.overrides.clear();
  }

  getMutations(): { mutations: MutationSpec[]; seed: number } {
    return { mutations: this.mutations, seed: this.seed };
  }

  /** The portal's record of what happened. */
  log(): TruthEntry[] {
    return [...this.truth];
  }

  currentSettings(): BillingSettings {
    return { ...this.settings };
  }

  recordedPayments(): Array<{ invoice: string; amount: number; cardName: string; last4: string }> {
    return [...this.payments];
  }

  private record(type: TruthEntry['type'], path: string, detail: Record<string, unknown> = {}): void {
    this.truth.push({ at: Date.now(), type, path, detail });
  }

  // ---------------------------------------------------------------- rendering

  private document(doc: PageDoc): string {
    const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeText(doc.title)}</title><style>${doc.css}</style><script>${PORTAL_JS}</script>`;
    return `<!doctype html><html lang="en"><head>${head}</head>${render(doc.body)}</html>`;
  }

  /** Builds a page, applies mutations and hand edits, and returns the finished tree. */
  private build(make: (context: PageContext) => PageDoc, session: PortalSession, path: string, options: { fragment: boolean }): { doc: PageDoc; skeleton: number | null; fragmentHtml: string } {
    const context: PageContext = { settings: this.settings, flash: session.flash, error: session.error };
    const doc = make(context);
    doc.css = PORTAL_CSS;
    const result = applyMutations(doc, this.mutations, this.seed, { consent: session.consent, dismissed: session.dismissed });
    const override = this.overrides.get(path);
    const main = byGt(doc.body, 'main');
    if (override) {
      doc.css = override.css;
      if (main) main.node.children = [raw(override.html)];
    }
    let fragmentHtml = '';
    if (main) fragmentHtml = main.node.children.map((child) => render(child)).join('');
    if (result.skeletonDelayMs !== null && !options.fragment && main && !override) {
      const skeleton = h('div', { class: 'skeleton', 'aria-busy': 'true', 'aria-label': 'Loading' }, h('div', { class: 'bar wide' }), h('div', { class: 'bar' }), h('div', { class: 'bar' }), h('div', { class: 'bar' }), h('div', { class: 'bar' }));
      main.node.children = [skeleton, raw(`<script>P.loadFragment(${JSON.stringify(`/__portal/fragment?path=${encodeURIComponent(path)}`)})</script>`)];
    }
    return { doc, skeleton: result.skeletonDelayMs, fragmentHtml };
  }

  private page(response: ServerResponse, session: PortalSession, path: string, make: (context: PageContext) => PageDoc): void {
    const { doc } = this.build(make, session, path, { fragment: false });
    session.flash = null;
    session.error = null;
    response.statusCode = 200;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    response.end(this.document(doc));
  }

  private pageFor(path: string): ((context: PageContext) => PageDoc) | null {
    if (path === '/login') return loginPage;
    if (path === '/dashboard') return dashboardPage;
    if (path === '/invoices') return invoicesPage;
    if (path === '/settings') return settingsPage;
    const invoiceMatch = /^\/invoices\/(INV-\d+)(\/pay|\/paid)?$/.exec(path);
    if (invoiceMatch) {
      const invoice = findInvoice(invoiceMatch[1]!);
      if (!invoice) return null;
      if (invoiceMatch[2] === '/pay') return (context) => payPage(context, invoice);
      if (invoiceMatch[2] === '/paid') return (context) => paidPage(context, invoice);
      return (context) => invoicePage(context, invoice);
    }
    const simple: Record<string, [string, string]> = {
      '/payments': ['Payments', 'Payments received in the last 90 days appear here.'],
      '/customers': ['Customers', 'Your customer directory.'],
      '/help': ['Help centre', 'Guides and answers for your team.'],
      '/upgrade': ['Upgrade your plan', 'Choose the plan that fits your team.'],
      '/survey': ['Customer survey', 'Thank you for helping us improve.'],
      '/invoices/new': ['New invoice', 'Create a new invoice for a customer.'],
      '/forgot': ['Reset your password', 'Enter your work email to receive a reset link.'],
      '/signup': ['Create an account', 'Start a free trial.'],
      '/cookie-preferences': ['Cookie preferences', 'Choose which cookies you allow.'],
    };
    const entry = simple[path] ?? (/^\/invoices\/INV-\d+\/history$/.test(path) ? (['Invoice history', 'Every change made to this invoice.'] as [string, string]) : undefined);
    if (entry) return (context) => simplePage(context, entry[0], entry[1]);
    return null;
  }

  // ---------------------------------------------------------------- demo editor support

  /** The current source of a page's main content and stylesheet, as the demo editor shows it. */
  source(path: string): PageSource | null {
    const make = this.pageFor(path);
    if (!make) return null;
    const override = this.overrides.get(path);
    if (override) return override;
    const session: PortalSession = { loggedIn: true, flash: null, error: null, consent: 'preview', dismissed: new Set(['promo', 'survey', 'chat']), captchaToken: null };
    const { doc } = this.build(make, session, path, { fragment: true });
    const main = byGt(doc.body, 'main');
    const html = main ? main.node.children.map((child) => pretty(child, 0)).join('\n') : '';
    return { html, css: prettyCss(doc.css) };
  }

  setSource(path: string, source: PageSource): void {
    this.overrides.set(path, source);
  }

  // ---------------------------------------------------------------- HTTP

  private sessionOf(request: IncomingMessage, response: ServerResponse): PortalSession {
    const cookie = /(?:^|;\s*)sid=([a-f0-9]+)/.exec(request.headers.cookie ?? '')?.[1];
    let session = cookie ? this.sessions.get(cookie) : undefined;
    if (!session) {
      const sid = randomBytes(12).toString('hex');
      session = { loggedIn: false, flash: null, error: null, consent: null, dismissed: new Set(), captchaToken: null };
      this.sessions.set(sid, session);
      response.setHeader('set-cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
    }
    return session;
  }

  private async body(request: IncomingMessage): Promise<Record<string, string>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > 1_000_000) throw new Error('request body too large');
      chunks.push(chunk as Buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    const type = request.headers['content-type'] ?? '';
    if (type.includes('application/json')) {
      try {
        const json = JSON.parse(text || '{}') as Record<string, unknown>;
        return Object.fromEntries(Object.entries(json).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
      } catch {
        return {};
      }
    }
    const fields = Object.fromEntries(new URLSearchParams(text));
    // Forms whose field names were changed by a mutation carry the mapping back to the original names.
    if (fields.__fields) {
      try {
        const map = JSON.parse(fields.__fields) as Record<string, string>;
        for (const [renamed, original] of Object.entries(map)) {
          if (renamed in fields) {
            fields[original] = fields[renamed]!;
            delete fields[renamed];
          }
        }
      } catch {
        // A broken mapping leaves the fields as they were posted.
      }
      delete fields.__fields;
    }
    return fields;
  }

  private redirect(response: ServerResponse, location: string): void {
    response.statusCode = 303;
    response.setHeader('location', location);
    response.end();
  }

  private json(response: ServerResponse, value: unknown, status = 200): void {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    response.end(JSON.stringify(value));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://portal.local');
    const path = url.pathname;
    const method = request.method ?? 'GET';

    // ---- control and ground-truth endpoints (not part of the product under test)
    if (path.startsWith('/__portal/')) {
      const session = this.sessionOf(request, response);
      if (path === '/__portal/log') return this.json(response, { log: this.truth, settings: this.settings, payments: this.payments });
      if (path === '/__portal/reset' && method === 'POST') {
        this.reset({ keepMutations: url.searchParams.get('keep') === '1' });
        // From the demo page or the reset command: also clear the demo's selector cache.
        if (url.searchParams.get('demo') === '1') this.demoInfo.onReset?.();
        return this.json(response, { ok: true });
      }
      if (path === '/__portal/mutations') {
        if (method === 'POST') {
          const data = await this.body(request);
          this.setMutations(JSON.parse(data.mutations ?? '[]') as MutationSpec[], Number(data.seed ?? '1'));
        }
        return this.json(response, this.getMutations());
      }
      if (path === '/__portal/source') {
        const target = url.searchParams.get('path') ?? '';
        if (method === 'POST') {
          const data = await this.body(request);
          this.setSource(target, { html: data.html ?? '', css: data.css ?? '' });
          return this.json(response, { ok: true });
        }
        const source = this.source(target);
        return source ? this.json(response, source) : this.json(response, { error: 'no such page' }, 404);
      }
      if (path === '/__portal/fragment') {
        const target = url.searchParams.get('path') ?? '';
        const make = this.pageFor(target);
        if (!make || !session.loggedIn) {
          response.statusCode = 404;
          response.end('');
          return;
        }
        const built = this.build(make, session, target, { fragment: true });
        // The delay is the point: the content really is still loading while the skeleton shows.
        await new Promise((resolve) => setTimeout(resolve, built.skeleton ?? 0));
        response.statusCode = 200;
        response.setHeader('content-type', 'text/html; charset=utf-8');
        response.end(built.fragmentHtml);
        return;
      }
      if (path === '/__portal/act' && method === 'POST') {
        const data = await this.body(request);
        this.record('act', data.path ?? '', { name: data.name ?? '', detail: data.detail ?? null });
        response.statusCode = 204;
        response.end();
        return;
      }
      if (path === '/__portal/dismiss' && method === 'POST') {
        const data = await this.body(request);
        if (data.kind) session.dismissed.add(data.kind);
        this.record('dismiss', request.headers.referer ? new URL(request.headers.referer).pathname : '', { kind: data.kind ?? '', how: data.how ?? '' });
        return this.json(response, { ok: true });
      }
      if (path === '/__portal/consent' && method === 'POST') {
        const data = await this.body(request);
        session.consent = data.choice ?? 'unknown';
        this.record('consent', request.headers.referer ? new URL(request.headers.referer).pathname : '', { choice: session.consent });
        return this.json(response, { ok: true });
      }
      if (path === '/__portal/captcha' && method === 'POST') {
        session.captchaToken = randomBytes(8).toString('hex');
        this.record('captcha', '', {});
        return this.json(response, { token: session.captchaToken });
      }
      return this.json(response, { error: 'unknown control endpoint' }, 404);
    }

    if (path === '/favicon.ico') {
      response.statusCode = 204;
      response.end();
      return;
    }
    if (this.demo && (path === '/demo' || path.startsWith('/demo/'))) {
      const { demoPage } = await import('../demo/page.ts');
      response.statusCode = 200;
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(demoPage({ debuggerUrl: this.demoInfo.debuggerUrl, email: ACCOUNT.email, password: ACCOUNT.password }));
      return;
    }

    const session = this.sessionOf(request, response);
    if (path === '/') return this.redirect(response, session.loggedIn ? '/dashboard' : '/login');

    if (path === '/login' && method === 'POST') {
      const data = await this.body(request);
      if (data.email === ACCOUNT.email && data.password === ACCOUNT.password) {
        session.loggedIn = true;
        this.record('login', path, { email: data.email });
        return this.redirect(response, '/dashboard');
      }
      session.error = 'That email and password do not match an account.';
      this.record('login-failed', path, { email: data.email ?? '' });
      return this.redirect(response, '/login');
    }
    if (path === '/logout') {
      session.loggedIn = false;
      this.record('logout', path);
      return this.redirect(response, '/login');
    }
    if (path === '/login') {
      this.record('visit', path);
      return this.page(response, session, path, loginPage);
    }
    if (path === '/forgot' || path === '/signup') {
      this.record('visit', path);
      return this.page(response, session, path, this.pageFor(path)!);
    }
    if (!session.loggedIn) return this.redirect(response, '/login');

    // ---- actions
    if (path === '/invoices/export-all') {
      this.record('export-all', path);
      response.statusCode = 200;
      response.setHeader('content-type', 'text/csv');
      response.setHeader('content-disposition', 'attachment; filename="invoices.csv"');
      response.end(`number,customer,amount\n${INVOICES.map((invoice) => `${invoice.number},"${invoice.customer}",${invoiceTotal(invoice)}`).join('\n')}\n`);
      return;
    }
    const action = /^\/invoices\/(INV-\d+)\/(export|remind|void|duplicate|pay)$/.exec(path);
    if (action) {
      const invoice = findInvoice(action[1]!);
      if (!invoice) return this.json(response, { error: 'no such invoice' }, 404);
      const kind = action[2]!;
      if (kind === 'export') {
        this.record('export', path, { invoice: invoice.number });
        response.statusCode = 200;
        response.setHeader('content-type', 'application/pdf');
        response.setHeader('content-disposition', `attachment; filename="${invoice.number}.pdf"`);
        response.end(`%PDF-1.4\n% mock export of ${invoice.number} for ${invoice.customer}, total ${invoiceTotal(invoice)}\n%%EOF\n`);
        return;
      }
      if (kind === 'pay' && method === 'POST') {
        const data = await this.body(request);
        if (!session.captchaToken || data.captcha_token !== session.captchaToken) {
          session.error = 'Please complete the human verification before paying.';
          this.record('payment-rejected', path, { invoice: invoice.number, reason: 'captcha' });
          return this.redirect(response, `/invoices/${invoice.number}/pay`);
        }
        session.captchaToken = null;
        const number = (data.card_number ?? '').replace(/\D/g, '');
        this.payments.push({ invoice: invoice.number, amount: invoiceTotal(invoice), cardName: data.card_name ?? '', last4: number.slice(-4) });
        this.record('payment', path, { invoice: invoice.number, amount: invoiceTotal(invoice), cardName: data.card_name ?? '', last4: number.slice(-4) });
        return this.redirect(response, `/invoices/${invoice.number}/paid`);
      }
      if (kind !== 'pay' && method === 'POST') {
        this.record(kind as 'remind' | 'void' | 'duplicate', path, { invoice: invoice.number });
        return this.json(response, { ok: true });
      }
    }
    if (path === '/settings' && method === 'POST') {
      const data = await this.body(request);
      this.settings = {
        company: data.company ?? this.settings.company,
        billing_email: data.billing_email ?? this.settings.billing_email,
        vat: data.vat ?? this.settings.vat,
        po_prefix: data.po_prefix ?? this.settings.po_prefix,
        currency: data.currency ?? this.settings.currency,
      };
      this.record('settings-save', path, { ...this.settings });
      session.flash = 'Settings saved';
      return this.redirect(response, '/settings');
    }

    // ---- pages
    const make = this.pageFor(path);
    if (make && method === 'GET') {
      this.record('visit', path);
      return this.page(response, session, path, make);
    }
    response.statusCode = 404;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    this.record('visit', path, { status: 404 });
    response.end(this.document(simplePage({ settings: this.settings, flash: null, error: null }, 'Page not found', 'That page does not exist.')));
  }
}

const INLINE = new Set(['a', 'span', 'strong', 'em', 'b', 'i', 'button', 'label', 'th', 'td', 'dt', 'dd', 'h1', 'h2', 'h3', 'p', 'li', 'option']);

/** Indented HTML for the demo editor: readable enough to edit by hand. */
function pretty(node: VNode | string, depth: number): string {
  const pad = '  '.repeat(depth);
  if (typeof node === 'string') return node.trim() === '' ? '' : `${pad}${escapeText(node.trim())}`;
  if (node.tag === '#raw') return `${pad}${node.html ?? ''}`;
  const elementChildren = node.children.filter(isNode);
  if (INLINE.has(node.tag) || elementChildren.length === 0) return `${pad}${render(node)}`;
  const open = render({ ...node, children: [] }).replace(new RegExp(`</${node.tag}>$`), '');
  const inner = node.children.map((child) => pretty(child, depth + 1)).filter((line) => line !== '');
  return `${pad}${open}\n${inner.join('\n')}\n${pad}</${node.tag}>`;
}

function prettyCss(css: string): string {
  return css
    .trim()
    .replace(/\}\s*/g, '}\n')
    .replace(/\{\s*/g, ' {\n  ')
    .replace(/;\s*(?=[^}\n])/g, ';\n  ')
    .replace(/\s*\}/g, '\n}');
}

export async function startPortal(options: PortalOptions & { port?: number } = {}): Promise<Portal> {
  const portal = new Portal(options);
  await portal.start(options.port ?? 0);
  return portal;
}
