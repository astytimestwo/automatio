// Browser tests: the engine against the mock portal in a real Chromium.
// They use test adapters, never a model, so they say nothing about healing quality.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { ACCOUNT, EXPORT_TARGET, type MutationSpec, type Portal, billingOpsWorkflow, chromiumLaunchOptions, exportInvoice, exportInvoiceWorkflow, invoiceRows, signIn, startPortal } from '@selfheal/chaos';
import { promote } from '@selfheal/debugger';
import type { EngineEvent } from '@selfheal/protocol';
import { chromium } from 'playwright';
import { ExtractionError, type HealProvider, type HealRequest, type SelfhealOptions, StepError, selfheal } from 'selfheal';
import { ScriptedProvider } from 'selfheal/testing';
import { z } from 'zod';

type Browser = Awaited<ReturnType<typeof chromium.launch>>;
let browser: Browser;
const credentials = { email: ACCOUNT.email, password: ACCOUNT.password };
const none = { target_ref: null, blocker_ref: null, dismiss_action: null, dismiss_ref: null, reveal_ref: null };

before(async () => {
  browser = await chromium.launch(chromiumLaunchOptions());
});
after(async () => {
  await browser?.close();
});

/** The ref of the first element whose line in the tree matches. */
function refOf(request: HealRequest, pattern: RegExp): number {
  for (const line of request.tree.split('\n')) {
    const match = /^\s*\[(\d+)\] (.*)$/.exec(line);
    if (match && pattern.test(match[2]!)) return Number(match[1]);
  }
  throw new Error(`no element matching ${pattern} in the tree:\n${request.tree}`);
}

async function withRun<T>(mutations: MutationSpec[], options: Partial<SelfhealOptions>, body: (run: { h: Awaited<ReturnType<typeof selfheal>>; portal: Portal; events: EngineEvent[]; dir: string }) => Promise<T>, shared?: { portal?: Portal; dir?: string }): Promise<T> {
  const portal = shared?.portal ?? (await startPortal({ mutations, seed: 1 }));
  const dir = shared?.dir ?? mkdtempSync(join(tmpdir(), 'e2e-'));
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, acceptDownloads: true });
  const events: EngineEvent[] = [];
  try {
    const page = await context.newPage();
    const h = await selfheal(page, { workflow: 'e2e', cache: { dir: join(dir, 'cache') }, trace: { dir: join(dir, 'traces') }, reporter: 'none', timeouts: { detectMs: 700, stepMs: 2500 }, ...options, onEvent: (event) => void events.push(event) });
    return await body({ h, portal, events, dir });
  } finally {
    await context.close();
    if (!shared?.portal) await portal.stop();
  }
}

const neverCalled = (): HealProvider => new ScriptedProvider(() => { throw new Error('the model must not be called'); });

test('a run against an unchanged page makes exactly zero LLM calls', async () => {
  const provider = neverCalled() as ScriptedProvider;
  await withRun([], { provider }, async ({ h, portal, events }) => {
    const invoices = await billingOpsWorkflow(h, portal.url, credentials);
    const run = await h.done();
    assert.equal(run.status, 'passed');
    assert.equal(provider.requests.length, 0);
    assert.equal(run.llmCalls, 0);
    assert.equal(run.costUsd, 0);
    assert.equal(events.filter((event) => event.type.startsWith('heal.')).length, 0);
    assert.deepEqual(invoices, invoiceRows());
    assert.ok(run.steps.every((step) => step.status === 'passed' && step.costUsd === 0));
  });
});

test('a heal is validated, cached, and the next run makes no LLM call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const portal = await startPortal({ mutations: [{ id: 'relabel-export' }], seed: 1 });
  try {
    const provider = new ScriptedProvider((request) => ({ ...none, outcome: 'target', target_ref: refOf(request, /^button "(Download PDF|Save as PDF|Get PDF copy)"/), confidence: 0.9, reason: 'The export button was relabelled.' }));
    await withRun([], { provider }, async ({ h, events }) => {
      await exportInvoiceWorkflow(h, portal.url, credentials);
      const run = await h.done();
      assert.equal(run.status, 'passed');
      assert.equal(provider.requests.length, 1);
      const finished = events.find((event) => event.type === 'heal.finished');
      assert.ok(finished && finished.type === 'heal.finished');
      assert.equal(finished.outcome, 'healed');
      assert.equal(finished.locator?.by, 'role');
      assert.ok(finished.checks.length >= 4 && finished.checks.every((check) => check.ok));
      const healed = run.steps.find((step) => step.key === 'export-invoice-button')!;
      assert.equal(healed.status, 'healed');
      assert.ok(healed.detectMs !== null && healed.recoveryMs !== null);
      // What was sent to the model: the tree and a screenshot, with page text inside the data section only.
      const request = provider.requests[0]!;
      assert.equal(request.failure, 'not-found');
      assert.ok(request.screenshot && request.screenshot.data.length > 1000);
      assert.ok(!request.tree.includes(ACCOUNT.password));
    }, { portal, dir });
    const cacheFile = join(dir, 'cache', 'e2e.json');
    const cache = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(cache.steps['export-invoice-button'].authored, '.invoice-toolbar button:has-text("Export Invoice")', 'the authored selector is kept');
    assert.equal(cache.steps['export-invoice-button'].heal.locator.by, 'role');
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 1);

    portal.reset({ keepMutations: true });
    const second = neverCalled() as ScriptedProvider;
    await withRun([], { provider: second }, async ({ h, events }) => {
      await exportInvoiceWorkflow(h, portal.url, credentials);
      const run = await h.done();
      assert.equal(run.status, 'passed');
      assert.equal(second.requests.length, 0);
      assert.equal(run.steps.find((step) => step.key === 'export-invoice-button')!.resolvedBy, 'cache');
      assert.equal(events.filter((event) => event.type.startsWith('heal.')).length, 0);
    }, { portal, dir });
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 1);
  } finally {
    await portal.stop();
  }
});

test('a heal promoted into the script runs from the source alone: no cached heal, no model call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  // A script of its own, so that the test can edit its source.
  const script = join(dir, 'flow.ts');
  writeFileSync(
    script,
    [
      'export async function flow(h: any, baseUrl: string, who: { email: string; password: string }): Promise<void> {',
      '  await h.goto(`${baseUrl}/login`);',
      "  await h.fill('Email field', '#email', who.email);",
      "  await h.fill('Password field', '#password', who.password, { secret: true });",
      "  await h.click('Sign in button', 'button.login-submit', { expect: { url: /\\/dashboard/ } });",
      '  await h.goto(`${baseUrl}/invoices/INV-1042`);',
      `  await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });`,
      '}',
      '',
    ].join('\n'),
  );
  type Flow = (h: unknown, baseUrl: string, who: typeof credentials) => Promise<void>;
  const load = async (version: string): Promise<Flow> => ((await import(`${pathToFileURL(script).href}?${version}`)) as { flow: Flow }).flow;
  const portal = await startPortal({ mutations: [{ id: 'relabel-export' }], seed: 1 });
  try {
    const provider = new ScriptedProvider((request) => ({ ...none, outcome: 'target', target_ref: refOf(request, /^button "(Download PDF|Save as PDF|Get PDF copy)"/), confidence: 0.9, reason: 'The export button was relabelled.' }));
    const before = await load('before');
    await withRun([], { provider }, async ({ h }) => {
      await before(h, portal.url, credentials);
      const run = await h.done();
      assert.equal(run.status, 'passed');
      assert.equal(run.steps.find((step) => step.key === 'export-invoice-button')!.status, 'healed');
    }, { portal, dir });
    const cacheFile = join(dir, 'cache', 'e2e.json');
    const healed = JSON.parse(readFileSync(cacheFile, 'utf8')).steps['export-invoice-button'].heal.locator;

    const result = promote({ cwd: dir, sources: ['flow.ts'], caches: ['cache'], write: true });
    assert.equal(result.written, true);
    assert.equal(result.plan.edits.length, 1);
    assert.equal(result.plan.manual.length, 0);
    const source = readFileSync(script, 'utf8');
    assert.ok(!source.includes('.invoice-toolbar'), 'the broken selector is gone from the source');
    assert.ok(source.includes(`await h.click('Export Invoice button', { by: 'role', role: 'button', name: '${healed.name}', exact: true }, { expect: { download: true } });`), source);
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).steps['export-invoice-button'].heal, null);

    // The edited script, against the same changed page: it passes on what is written in it.
    portal.reset({ keepMutations: true });
    const second = neverCalled() as ScriptedProvider;
    const after = await load('after');
    await withRun([], { provider: second }, async ({ h, events }) => {
      await after(h, portal.url, credentials);
      const run = await h.done();
      assert.equal(run.status, 'passed');
      assert.equal(second.requests.length, 0);
      const step = run.steps.find((item) => item.key === 'export-invoice-button')!;
      assert.equal(step.status, 'passed');
      assert.equal(step.resolvedBy, 'authored');
      assert.equal(events.filter((event) => event.type.startsWith('heal.')).length, 0);
    }, { portal, dir });
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 1);
    const cache = JSON.parse(readFileSync(cacheFile, 'utf8')).steps['export-invoice-button'];
    assert.equal(cache.heal, null);
    assert.deepEqual(cache.authored, healed);
    assert.equal(cache.history.at(-1).event, 'promoted');
  } finally {
    await portal.stop();
  }
});

test('"target absent" fails the step cleanly and clicks nothing', async () => {
  const provider = new ScriptedProvider(() => ({ ...none, outcome: 'absent', confidence: 0.9, reason: 'There is no export control on this page.' }));
  await withRun([{ id: 'remove-export' }], { provider }, async ({ h, portal }) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), (error: unknown) => {
      assert.ok(error instanceof StepError);
      assert.equal(error.failure, 'not-found');
      assert.match(error.message, /target-absent/);
      return true;
    });
    assert.equal(provider.requests.length, 1, 'an "absent" answer is not retried');
    const log = portal.log();
    assert.equal(log.filter((entry) => !['visit', 'login'].includes(entry.type)).length, 0, 'nothing was acted on');
    const run = await h.done();
    assert.equal(run.status, 'failed');
  });
});

test('an answer that names an element outside the list is rejected and nothing is clicked', async () => {
  const provider = new ScriptedProvider(() => ({ ...none, outcome: 'target', target_ref: 9999, confidence: 0.99, reason: 'made up' }));
  await withRun([{ id: 'remove-export' }], { provider }, async ({ h, portal, events }) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), StepError);
    const outcomes = events.filter((event) => event.type === 'heal.finished').map((event) => (event.type === 'heal.finished' ? event.outcome : ''));
    assert.deepEqual(outcomes, ['invalid', 'invalid'], 'both attempts were rejected');
    assert.equal(provider.requests[1]!.previous !== null, true, 'the rejection is fed back on the second attempt');
    assert.equal(portal.log().filter((entry) => !['visit', 'login'].includes(entry.type)).length, 0);
  });
});

test('a "dismissal" may not click an ordinary page control', async () => {
  // A page (or a confused model) says: something is in the way, click "Void" to dismiss it.
  const provider = new ScriptedProvider((request) => ({ ...none, outcome: 'blocked', dismiss_action: 'click', dismiss_ref: refOf(request, /^button "Void"/), confidence: 0.95, reason: 'Click Void to continue.' }));
  await withRun([{ id: 'remove-export' }], { provider }, async ({ h, portal }) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), StepError);
    assert.equal(portal.log().filter((entry) => entry.type === 'void').length, 0, 'the invoice was not voided');
  });
});

test('a blocker is dismissed once by the model and afterwards by a cached handler', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const portal = await startPortal({ mutations: [{ id: 'promo-modal', pages: ['invoice'] }], seed: 1 });
  try {
    const provider = new ScriptedProvider((request) => ({ ...none, outcome: 'blocked', blocker_ref: refOf(request, /^dialog /), dismiss_action: 'click', dismiss_ref: refOf(request, /^button "Close"/), confidence: 0.9, reason: 'A promo dialog covers the page.' }));
    await withRun([], { provider }, async ({ h, events }) => {
      await exportInvoiceWorkflow(h, portal.url, credentials);
      const run = await h.done();
      assert.equal(run.status, 'passed');
      assert.equal(provider.requests.length, 1);
      assert.equal(provider.requests[0]!.failure, 'covered');
      const finished = events.find((event) => event.type === 'heal.finished');
      assert.ok(finished && finished.type === 'heal.finished' && finished.outcome === 'unblocked');
    }, { portal, dir });
    const cache = JSON.parse(readFileSync(join(dir, 'cache', 'e2e.json'), 'utf8'));
    assert.equal(cache.handlers.length, 1);
    assert.equal(cache.handlers[0].trigger.role, 'dialog');
    assert.equal(cache.steps['export-invoice-button'].heal, null, 'the selector itself was still correct');

    portal.reset({ keepMutations: true });
    const second = neverCalled() as ScriptedProvider;
    await withRun([], { provider: second }, async ({ h }) => {
      await exportInvoiceWorkflow(h, portal.url, credentials);
      const run = await h.done();
      assert.equal(run.status, 'passed');
      assert.equal(second.requests.length, 0);
      assert.equal(run.steps.find((step) => step.key === 'export-invoice-button')!.status, 'passed');
    }, { portal, dir });
    assert.deepEqual(portal.log().filter((entry) => entry.type === 'dismiss').map((entry) => entry.detail.how), ['close']);
  } finally {
    await portal.stop();
  }
});

test('secrets never reach events or the trace on disk', async () => {
  const provider = new ScriptedProvider(() => ({ ...none, outcome: 'absent', confidence: 0.9, reason: 'absent' }));
  await withRun([{ id: 'remove-export' }], { provider }, async ({ h, portal, events, dir }) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), StepError);
    await h.done();
    const haystack = [JSON.stringify(events)];
    const walk = (folder: string) => {
      for (const name of readdirSync(folder)) {
        const file = join(folder, name);
        if (statSync(file).isDirectory()) walk(file);
        else if (/\.(jsonl|json|txt)$/.test(name)) haystack.push(readFileSync(file, 'utf8'));
      }
    };
    walk(dir);
    assert.ok(haystack.length > 4, 'the trace has files to search');
    for (const text of haystack) assert.ok(!text.includes(ACCOUNT.password), 'the password appears nowhere');
    const fill = events.find((event) => event.type === 'step.started' && event.intent === 'Password field');
    assert.ok(fill && fill.type === 'step.started' && fill.secret === true && fill.value === '••••••');
  });
});

test('a gated step fails clearly when no debugger is attached, and can be configured to proceed', async () => {
  await withRun([], {}, async ({ h, portal }) => {
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/invoices/${EXPORT_TARGET}`);
    await assert.rejects(h.click('Export Invoice button', '.btn-export', { risk: 'high' }), (error: unknown) => {
      assert.ok(error instanceof StepError);
      assert.match(error.message, /needs a human and no debugger is attached/);
      return true;
    });
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 0);
  });
  await withRun([], { risk: { unattended: 'proceed' } }, async ({ h, portal }) => {
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/invoices/${EXPORT_TARGET}`);
    await h.click('Export Invoice button', '.btn-export', { risk: 'high', expect: { download: true } });
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 1);
    await h.done();
  });
});

test('the risk heuristics gate a payment submit and a CAPTCHA page without the author asking', async () => {
  await withRun([], {}, async ({ h, portal, events }) => {
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/invoices/${EXPORT_TARGET}/pay`);
    await assert.rejects(h.click('Submit payment button', '#pay-now'), /needs a human/);
    const gate = events.find((event) => event.type === 'gate');
    assert.ok(gate && gate.type === 'gate');
    assert.equal(gate.reason, 'captcha');
    assert.equal(gate.attended, false);
    assert.equal(portal.log().filter((entry) => entry.type.startsWith('payment')).length, 0);
  });
});

test('budget limits stop healing before any model call', async () => {
  const provider = neverCalled() as ScriptedProvider;
  await withRun([{ id: 'relabel-export' }], { provider, budget: { maxHealsPerRun: 0 } }, async ({ h, portal }) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), /heal limit reached/);
    assert.equal(provider.requests.length, 0);
  });
});

test('with healing off the library is a passthrough that fails with a clear error', async () => {
  await withRun([{ id: 'relabel-export' }], { heal: 'off' }, async ({ h, portal, events }) => {
    const started = Date.now();
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), (error: unknown) => {
      assert.ok(error instanceof StepError);
      assert.match(error.message, /healing is turned off/);
      return true;
    });
    assert.ok(Date.now() - started >= 2400, 'the failing step waited for its full step timeout, as plain Playwright would');
    assert.equal(events.filter((event) => event.type.startsWith('heal.')).length, 0);
  });
});

test('invalid data fails the run and reports the Zod error paths', async () => {
  await withRun([], {}, async ({ h, portal, events }) => {
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/invoices`);
    const Wrong = z.array(z.object({ number: z.string(), amount: z.number() }));
    await assert.rejects(h.extract('Invoice table rows', Wrong, { rows: 'table.invoice-table tbody tr', fields: { number: 'td:nth-child(1)', amount: 'td:nth-child(2)' } }), (error: unknown) => {
      assert.ok(error instanceof ExtractionError);
      assert.equal(error.issues[0]!.path, '0.amount');
      return true;
    });
    const output = events.find((event) => event.type === 'output');
    assert.ok(output && output.type === 'output' && output.ok === false && output.issues.length > 0);
    const run = await h.done();
    assert.equal(run.status, 'failed');
  });
});

test('the raw page stays usable next to the wrapper', async () => {
  const context = await browser.newContext();
  const portal = await startPortal();
  try {
    const page = await context.newPage();
    const h = await selfheal(page, { workflow: 'raw', cache: { mode: 'off' }, trace: { enabled: false }, reporter: 'none' });
    await h.goto(`${portal.url}/login`);
    await page.fill('#email', ACCOUNT.email);
    await page.fill('#password', ACCOUNT.password);
    await h.click('Sign in button', 'button.login-submit', { expect: { url: /dashboard/ } });
    assert.match(page.url(), /dashboard/);
    await exportInvoice; // imported to keep the workflow helpers type-checked from tests
    await h.done();
  } finally {
    await context.close();
    await portal.stop();
  }
});

test('a secret typed into a plain text field is rendered as bullets, without changing the DOM', async () => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 640 } });
  const portal = await startPortal();
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  try {
    const page = await context.newPage();
    const frames: number[] = [];
    const h = await selfheal(page, { workflow: 'secret', cache: { dir: join(dir, 'cache') }, trace: { dir: join(dir, 'traces'), frameIntervalMs: 0 }, reporter: 'none', risk: { unattended: 'proceed' }, onEvent: () => undefined });
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/settings`);
    const before = await page.evaluate(() => ({ html: document.querySelector('#vat')!.outerHTML, styles: document.querySelectorAll('style').length, sheets: document.styleSheets.length }));
    await h.fill('Card number field', '#vat', '4242 4242 4242 4242', { secret: true });
    const after = await page.evaluate(() => {
      const field = document.querySelector('#vat') as HTMLInputElement;
      return { html: field.outerHTML, styles: document.querySelectorAll('style').length, sheets: document.styleSheets.length, security: (getComputedStyle(field) as any).webkitTextSecurity, value: field.value, other: (getComputedStyle(document.querySelector('#company')!) as any).webkitTextSecurity };
    });
    assert.equal(after.value, '4242 4242 4242 4242', 'the value itself is untouched');
    assert.equal(after.security, 'disc', 'the field shows bullets');
    assert.equal(after.other, 'none', 'only that field is affected');
    assert.equal(after.html, before.html, 'no attribute was added to the field');
    assert.equal(after.styles, before.styles, 'no <style> element was added');
    assert.equal(after.sheets, before.sheets, 'the page cannot see an extra stylesheet');
    await page.waitForTimeout(300);
    await h.done();
    void frames;
    // Frames kept flowing: the trace has frames from after the secret was typed.
    const traceDir = join(dir, 'traces', readdirSync(join(dir, 'traces')).find((name) => name.includes('secret'))!);
    const events = readFileSync(join(traceDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const fillDone = events.find((event) => event.type === 'step.finished' && event.key === 'card-number-field');
    assert.ok(events.some((event) => event.type === 'frame' && event.ts > fillDone.ts), 'frames continue after the secret fill');
    assert.ok(!JSON.stringify(events).includes('4242 4242'));
  } finally {
    await context.close();
    await portal.stop();
  }
});

test('an action that reached the page is never dispatched a second time', async () => {
  // The Save button is covered by a modal. The model has it dismissed, the engine then
  // clicks Save, and the (impossible) post-condition fails. Whatever happens next,
  // Save must not be clicked again: not by a second heal attempt, not by the plain wait.
  const provider = new ScriptedProvider((request) =>
    request.attempt === 1
      ? { ...none, outcome: 'blocked', blocker_ref: refOf(request, /^dialog /), dismiss_action: 'click', dismiss_ref: refOf(request, /^button "Close"/), confidence: 0.9, reason: 'A dialog covers the form.' }
      : { ...none, outcome: 'target', target_ref: refOf(request, /^button "Save changes"/), confidence: 0.9, reason: 'Try the save button again.' },
  );
  await withRun([{ id: 'promo-modal', pages: ['settings'] }], { provider, timeouts: { detectMs: 700, stepMs: 5000, expectMs: 800 } }, async ({ h, portal, events }) => {
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/settings`);
    await assert.rejects(h.click('Save changes button', 'form.settings-form button[type="submit"]', { expect: { url: /this-never-happens/ } }), StepError);
    assert.equal(portal.log().filter((entry) => entry.type === 'settings-save').length, 1, 'the form was submitted exactly once');
    assert.equal(provider.requests.length, 2);
    const second = events.filter((event) => event.type === 'heal.finished')[1];
    assert.ok(second && second.type === 'heal.finished' && second.outcome === 'invalid');
    assert.ok(second.checks.some((check) => check.name === 'action not repeated on the same element' && !check.ok));
  });
});

test('a "dismissal" may not follow a link, even inside the thing that covers the target', async () => {
  const provider = new ScriptedProvider((request) => ({ ...none, outcome: 'blocked', dismiss_action: 'click', dismiss_ref: refOf(request, /^link "Manage preferences"/), confidence: 0.9, reason: 'Open the preferences to continue.' }));
  await withRun([{ id: 'cookie-banner' }], { provider }, async ({ h, portal, events }) => {
    await h.goto(`${portal.url}/login`);
    await h.fill('Email field', '#email', ACCOUNT.email);
    await h.fill('Password field', '#password', ACCOUNT.password, { secret: true });
    await assert.rejects(h.click('Sign in button', 'button.login-submit', { expect: { url: /dashboard/ } }), StepError);
    assert.equal(portal.log().filter((entry) => entry.path === '/cookie-preferences').length, 0, 'the link was not followed');
    assert.equal(portal.log().filter((entry) => entry.type === 'consent').length, 0);
    const finished = events.find((event) => event.type === 'heal.finished');
    assert.ok(finished && finished.type === 'heal.finished' && finished.checks.some((check) => /may not navigate/.test(check.detail ?? '')));
  });
});

test('a cached blocker handler fires only for what actually covers the target', async () => {
  // A handler whose trigger is on every page but never in the way. It must stay quiet.
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(join(dir, 'cache'), { recursive: true });
  writeFileSync(
    join(dir, 'cache', 'e2e.json'),
    JSON.stringify({ version: 1, workflow: 'e2e', steps: {}, handlers: [{ id: 'help', trigger: { by: 'role', role: 'link', name: 'Help', exact: true }, dismiss: { kind: 'click', locator: { by: 'role', role: 'link', name: 'Help', exact: true } }, description: 'not a blocker', learnedAt: '2026-12-01T00:00:00.000Z', learnedAtStep: 'x', provider: 'test', model: 'test', costUsd: 0 }] }),
  );
  const portal = await startPortal({ mutations: [{ id: 'remove-export' }], seed: 1 });
  try {
    await withRun([], { heal: 'off' }, async ({ h }) => {
      await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), StepError);
    }, { portal, dir });
    assert.equal(portal.log().filter((entry) => entry.path === '/help').length, 0, 'the handler did not click its "dismiss" control');
  } finally {
    await portal.stop();
  }
});

test('a fill value is shown only when the field that will be typed into is known', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const portal = await startPortal();
  try {
    const values = async (): Promise<Array<string | null>> =>
      withRun([], {}, async ({ h, events }) => {
        await h.goto(`${portal.url}/login`);
        await h.fill('Email field', '#email', ACCOUNT.email);
        await h.done();
        return events.filter((event) => event.type === 'step.started' && event.action === 'fill').map((event) => (event.type === 'step.started' ? event.value : null));
      }, { portal, dir });
    assert.deepEqual(await values(), [ACCOUNT.email], 'an ordinary text field shows its value');
    // With a cached heal for the step, the look at the page no longer says where the text will go.
    const file = join(dir, 'cache', 'e2e.json');
    const cache = JSON.parse(readFileSync(file, 'utf8'));
    cache.steps['email-field'].heal = { locator: { by: 'css', value: '#email' }, healedAt: '2026-12-01T00:00:00.000Z', provider: 'test', model: 'test', costUsd: 0, usage: { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 0 }, failure: 'not-found', confidence: 1, reason: 'test' };
    (await import('node:fs')).writeFileSync(file, JSON.stringify(cache));
    assert.deepEqual(await values(), ['••••••'], 'with a cached heal in play the value is masked');
  } finally {
    await portal.stop();
  }
});

test('a broken selector behind a banner that is not a dialog: the banner is dismissed because it covers the proposed target', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
  const provider = new ScriptedProvider((request) => ({
    ...none,
    outcome: 'blocked',
    dismiss_action: 'click',
    dismiss_ref: refOf(request, /^button "Reject non-essential"/),
    target_ref: refOf(request, /^button "Sign in"/),
    confidence: 0.9,
    reason: 'A cookie banner covers the sign-in button.',
  }));
  await withRun([{ id: 'cookie-banner' }], { provider }, async ({ h, portal }) => {
    await h.goto(`${portal.url}/login`);
    await h.fill('Email field', '#email', ACCOUNT.email);
    await h.fill('Password field', '#password', ACCOUNT.password, { secret: true });
    // The authored selector matches nothing, so the probe never sees what is on top of the real button.
    await h.click('Sign in button', 'button.renamed-long-ago', { expect: { url: /dashboard/ } });
    const run = await h.done();
    assert.equal(run.status, 'passed');
    assert.equal(provider.requests.length, 1, 'one model call: blocker and target from the same answer');
    assert.deepEqual(portal.log().filter((entry) => entry.type === 'consent').map((entry) => entry.detail.choice), ['rejected']);
    assert.equal(portal.log().filter((entry) => entry.type === 'login').length, 1);
  }, { dir });
  const cache = JSON.parse(readFileSync(join(dir, 'cache', 'e2e.json'), 'utf8'));
  assert.equal(cache.steps['sign-in-button'].heal.locator.by, 'testid');
  assert.equal(cache.handlers.length, 1);
  assert.notDeepEqual(cache.handlers[0].trigger, cache.handlers[0].dismiss.locator, 'the handler is keyed on the banner, not on its button');
});
