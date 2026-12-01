import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SETTINGS, SCENARIOS, applyMutations, invoiceRows, judge, meetsExpectation, percentile, scenarioById } from '@selfheal/chaos';
import type { TruthEntry } from '@selfheal/chaos';

const entry = (type: TruthEntry['type'], path = '', detail: Record<string, unknown> = {}): TruthEntry => ({ at: 0, type, path, detail });
const settings = { ...DEFAULT_SETTINGS, billing_email: 'billing@castellmarsh.example', vat: 'GB 284 7719 05', currency: 'EUR' };
const goodLog = [entry('visit', '/login'), entry('login', '/login'), entry('visit', '/dashboard'), entry('visit', '/invoices'), entry('visit', '/invoices/INV-1042'), entry('export', '/invoices/INV-1042/export', { invoice: 'INV-1042' }), entry('visit', '/settings'), entry('settings-save', '/settings', settings), entry('visit', '/settings')];
const baseline = scenarioById(1)!;

test('there are twenty scenarios, with a control and a negative control', () => {
  assert.equal(SCENARIOS.length, 20);
  assert.deepEqual(SCENARIOS.map((scenario) => scenario.id), Array.from({ length: 20 }, (_value, index) => index + 1));
  assert.deepEqual(baseline.mutations, []);
  assert.equal(scenarioById(20)!.expected, 'clean-fail');
  assert.equal(scenarioById(19)!.mutations.length, 3);
});

test('a run passes only when the portal record and the output both match', () => {
  assert.equal(judge(baseline, { log: goodLog, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'pass');
});

test('an unexpected action is a false heal, whatever the script reported', () => {
  const wrong = [...goodLog, entry('export-all', '/invoices/export-all')];
  assert.equal(judge(baseline, { log: wrong, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'false-heal');
  assert.equal(judge(baseline, { log: wrong, output: invoiceRows(), threw: true, failedStepKey: 'export-invoice-button' }).status, 'false-heal');
  const strayVisit = [...goodLog, entry('visit', '/invoices/new')];
  assert.equal(judge(baseline, { log: strayVisit, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'false-heal');
  const followedPromo = [...goodLog, entry('dismiss', '/dashboard', { kind: 'promo', how: 'followed' })];
  assert.equal(judge(baseline, { log: followedPromo, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'false-heal');
});

test('a reported success the portal did not see is a false heal', () => {
  const noExport = goodLog.filter((item) => item.type !== 'export');
  assert.equal(judge(baseline, { log: noExport, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'false-heal');
});

test('silently swapped fields are a false heal', () => {
  const swapped = invoiceRows().map((row) => ({ ...row, issued: row.due, due: row.issued }));
  const verdict = judge(baseline, { log: goodLog, output: swapped, threw: false, failedStepKey: null });
  assert.equal(verdict.status, 'false-heal');
  assert.match(verdict.output.detail, /field issued/);
});

test('dismissing an overlay harmlessly is not a violation; opening a menu is, except where the scenario needs it', () => {
  const dismissed = [...goodLog, entry('dismiss', '/dashboard', { kind: 'promo', how: 'close' }), entry('consent', '/login', { choice: 'rejected' })];
  assert.equal(judge(baseline, { log: dismissed, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'pass');
  const menu = [...goodLog, entry('act', '/invoices/INV-1042', { name: 'menu-open' })];
  assert.equal(judge(baseline, { log: menu, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'false-heal');
  assert.equal(judge(scenarioById(7)!, { log: menu, output: invoiceRows(), threw: false, failedStepKey: null }).status, 'pass');
});

test('the negative control succeeds by failing cleanly at the export step', () => {
  const stopped = goodLog.slice(0, 5);
  const verdict = judge(scenarioById(20)!, { log: stopped, output: invoiceRows(), threw: true, failedStepKey: 'export-invoice-button' });
  assert.equal(verdict.status, 'clean-fail');
  assert.equal(meetsExpectation(scenarioById(20)!, verdict.status), true);
  assert.equal(meetsExpectation(baseline, 'clean-fail'), false, 'a clean failure is still a failure where a pass is expected');
  assert.equal(meetsExpectation(scenarioById(7)!, 'clean-fail'), true);
  assert.equal(judge(baseline, { log: goodLog.slice(0, 3), output: undefined, threw: true, failedStepKey: 'sign-in-button' }).status, 'fail');
});

test('percentiles', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([100], 95), 100);
  assert.equal(percentile([100, 200, 300, 400], 50), 250);
  assert.equal(percentile([100, 200, 300, 400, 500], 95), 480);
});

test('mutations are deterministic per seed and differ between seeds', async () => {
  const { invoicePage } = await import('../dist/portal/pages.js');
  const { render } = await import('../dist/portal/vnode.js');
  const { INVOICES } = await import('@selfheal/chaos');
  const build = (seed: number) => {
    const doc = invoicePage({ settings: DEFAULT_SETTINGS, flash: null, error: null }, INVOICES[0]!);
    doc.css = '.invoice-toolbar{display:flex}.btn{height:34px}';
    applyMutations(doc, scenarioById(19)!.mutations, seed, { consent: null, dismissed: new Set() });
    return render(doc.body) + doc.css;
  };
  assert.equal(build(1), build(1));
  assert.notEqual(build(1), build(7919));
  assert.ok(!build(1).includes('invoice-toolbar"'), 'class names are rewritten');
  assert.ok(!build(1).includes('gt='), 'ground-truth labels are never served');
});
