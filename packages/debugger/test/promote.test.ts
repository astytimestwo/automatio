// Promotion of cached heals into script source: the scanner, the plan and the write.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyEdits, createTools, describePromotion, findStepSites, planPromotion, promote, tokenize, unifiedDiff } from '@selfheal/debugger';
import { CacheFile, type LocatorDescriptor, stableStringify } from '@selfheal/protocol';

const usage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 0 };
const heal = (locator: LocatorDescriptor, extra: Record<string, unknown> = {}) => ({ locator, healedAt: '2026-12-01T00:00:00.000Z', provider: 'test:scripted', model: 'm', costUsd: 0, usage, failure: 'not-found' as const, confidence: 0.9, reason: 'r', ...extra });
const entry = (intent: string, authored: unknown, healed: ReturnType<typeof heal> | null, extra: Record<string, unknown> = {}) => ({ action: 'click', intent, authored, fingerprint: null, heal: healed, history: [], ...extra });
const cache = (workflow: string, steps: Record<string, unknown>) => ({ file: `/caches/${workflow}.json`, data: CacheFile.parse({ version: 1, workflow, steps, handlers: [] }) });

const SOURCE = `import type { Session } from 'selfheal';

// await h.click('Export Invoice button', '.commented-out');
export async function exportInvoice(h: Session, number: string): Promise<void> {
  await h.click(\`Link to invoice \${number}\`, \`table a:has-text("\${number}")\`, { expect: { url: /\\/invoices\\/"x"/ } });
  await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });
  await h.fill('Billing email field', { by: 'label', text: 'Billing email' }, 'a@b.example');
  await h.click('Save changes button', saveSelector);
}
`;
const role = (name: string): LocatorDescriptor => ({ by: 'role', role: 'button', name, exact: true });

test('the scanner finds string literals and is not fooled by comments, regular expressions or templates', () => {
  const tokens = tokenize(`a('it\\'s', "x//y", /"[/]'/g, \`t\${ b ? \`n\${1}\` : '}' }u\`) // 'no'\n/* "no" */ c = d / e / f;`);
  const strings = tokens.filter((token) => token.kind === 'string').map((token) => (token as { value: string }).value);
  assert.deepEqual(strings, ["it's", 'x//y']);
  assert.equal(tokens.filter((token) => token.kind === 'regex').length, 1);
  const template = tokens.find((token) => token.kind === 'template') as { parts: string[] };
  assert.deepEqual(template.parts, ['t', 'u']);
  // Division is not read as the start of a regular expression.
  assert.deepEqual(tokens.slice(-6).map((token) => (token as { text?: string }).text), ['d', '/', 'e', '/', 'f', ';']);
});

test('step sites carry the intent and the written selector when both are literals', () => {
  const sites = findStepSites('/src/flow.ts', SOURCE);
  assert.deepEqual(sites.map((site) => [site.line, 'literal' in site.intent ? site.intent.literal : site.intent.parts, site.target?.value ?? null]), [
    [5, ['Link to invoice ', ''], null],
    [6, 'Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")'],
    [7, 'Billing email field', { by: 'label', text: 'Billing email' }],
    [8, 'Save changes button', null],
  ]);
});

test('a heal whose step is written in plain literals becomes a one-line diff', () => {
  const plan = planPromotion([{ file: '/src/flow.ts', text: SOURCE }], [
    cache('export', {
      'export-invoice-button': entry('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', heal(role("Download 'PDF'"))),
      'billing-email-field': entry('Billing email field', { by: 'label', text: 'Billing email' }, heal({ by: 'label', text: 'Invoice email', exact: true }), { action: 'fill' }),
      'email-field': entry('Email field', '#email', null, { action: 'fill' }),
    }),
  ]);
  assert.equal(plan.heals, 2);
  assert.equal(plan.manual.length, 0);
  assert.deepEqual(plan.edits.map((edit) => [edit.line, edit.replacement]), [
    [6, "{ by: 'role', role: 'button', name: 'Download \\'PDF\\'', exact: true }"],
    [7, "{ by: 'label', text: 'Invoice email', exact: true }"],
  ]);
  const after = applyEdits(SOURCE, plan.edits);
  assert.ok(after.includes("await h.click('Export Invoice button', { by: 'role', role: 'button', name: 'Download \\'PDF\\'', exact: true }, { expect: { download: true } });"));
  assert.ok(after.includes("await h.fill('Billing email field', { by: 'label', text: 'Invoice email', exact: true }, 'a@b.example');"));
  // The edited source reads back as the healed locators: promoting again would change nothing.
  assert.deepEqual(findStepSites('/src/flow.ts', after).filter((site) => site.target).map((site) => site.target!.value), [role("Download 'PDF'"), { by: 'label', text: 'Invoice email', exact: true }]);
  assert.equal(
    unifiedDiff('src/flow.ts', SOURCE, plan.edits, 1),
    [
      '--- a/src/flow.ts',
      '+++ b/src/flow.ts',
      '@@ -5,4 +5,4 @@',
      '   await h.click(`Link to invoice ${number}`, `table a:has-text("${number}")`, { expect: { url: /\\/invoices\\/"x"/ } });',
      `-  await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });`,
      `+  await h.click('Export Invoice button', { by: 'role', role: 'button', name: 'Download \\'PDF\\'', exact: true }, { expect: { download: true } });`,
      `-  await h.fill('Billing email field', { by: 'label', text: 'Billing email' }, 'a@b.example');`,
      `+  await h.fill('Billing email field', { by: 'label', text: 'Invoice email', exact: true }, 'a@b.example');`,
      "   await h.click('Save changes button', saveSelector);",
    ].join('\n'),
  );
});

test('anything that cannot be replaced safely is left for a person, with the reason', () => {
  const sources = [{ file: '/src/flow.ts', text: SOURCE }];
  const reasons = (steps: Record<string, unknown>, options = {}) => {
    const plan = planPromotion(sources, [cache('w', steps)], options);
    assert.equal(plan.edits.length, 0, JSON.stringify(plan.edits));
    return plan.manual.map((item) => [item.key, item.reason, item.where.map((where) => where.line)]);
  };
  // The step text comes from a variable: the healed locator would hard-code one invoice.
  assert.deepEqual(reasons({ 'link-to-invoice-inv-1042': entry('Link to invoice INV-1042', 'table a:has-text("INV-1042")', heal({ by: 'role', role: 'link', name: 'INV-1042', exact: true })) }), [['link-to-invoice-inv-1042', 'built-from-variables', [5]]]);
  // The selector is a variable.
  assert.deepEqual(reasons({ 'save-changes-button': entry('Save changes button', 'form button', heal(role('Save'))) }), [['save-changes-button', 'selector-not-literal', [8]]]);
  // The script was edited after the heal.
  assert.deepEqual(reasons({ 'export-invoice-button': entry('Export Invoice button', '#old-selector', heal(role('Download PDF'))) }), [['export-invoice-button', 'selector-differs', [6]]]);
  assert.deepEqual(reasons({ gone: entry('A step that was removed', '#x', heal(role('X'))) }), [['gone', 'not-found', []]]);
  const exportStep = (extra: Record<string, unknown>) => ({ 'export-invoice-button': entry('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', heal(role('Download PDF'), extra)) });
  assert.deepEqual(reasons(exportStep({ reveal: [role('More actions')] })), [['export-invoice-button', 'opens-menu-first', []]]);
  assert.deepEqual(reasons(exportStep({ fragile: true })), [['export-invoice-button', 'fragile', []]]);
  assert.equal(planPromotion(sources, [cache('w', exportStep({ fragile: true }))], { includeFragile: true }).edits.length, 1);
  // Extraction entries are never rewritten.
  assert.deepEqual(reasons({ 'invoice-table-rows.number': entry('Invoice number', 'td:nth-child(1) a', heal({ by: 'column', header: 'Invoice' }), { action: 'extract', scope: 'invoice-table-rows' }) }), [['invoice-table-rows.number', 'extraction', []]]);
  // The step ran twice and only the second run needed a heal.
  assert.deepEqual(
    reasons({
      'export-invoice-button': entry('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', null),
      'export-invoice-button#2': entry('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', heal(role('Download PDF'))),
    }),
    [['export-invoice-button#2', 'occurrences-differ', [6]]],
  );
});

test('two workflows that healed the same line differently are a conflict; the same heal twice is one edit', () => {
  const sources = [{ file: '/src/flow.ts', text: SOURCE }];
  const step = (name: string | null) => ({ 'export-invoice-button': entry('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', name === null ? null : heal(role(name))) });
  const conflict = planPromotion(sources, [cache('a', step('Download PDF')), cache('b', step('Save as PDF'))]);
  assert.equal(conflict.edits.length, 0);
  assert.deepEqual(conflict.manual.map((item) => [item.workflow, item.reason]), [['a', 'conflict'], ['b', 'conflict']]);
  const agree = planPromotion(sources, [cache('a', step('Download PDF')), cache('b', step('Download PDF')), cache('c', step(null))]);
  assert.equal(agree.edits.length, 1);
  assert.deepEqual(agree.edits[0]!.sources.map((source) => source.workflow), ['a', 'b']);
  assert.match(agree.edits[0]!.notes.join(' '), /workflow "c" runs this step too and has no heal/);
});

test('nothing is written without the flag; with it the source is edited and the heal leaves the cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'promote-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, '.selfheal'));
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(dir, 'src', 'flow.ts'), SOURCE);
  writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), SOURCE);
  const authored = '.invoice-toolbar button:has-text("Export Invoice")';
  const file = join(dir, '.selfheal', 'export.json');
  const original = stableStringify(cache('export', { 'export-invoice-button': entry('Export Invoice button', authored, heal(role('Download PDF'))), 'email-field': entry('Email field', '#email', null) }).data);
  writeFileSync(file, original);
  // A trace index and other JSON next to the cache are not cache files.
  writeFileSync(join(dir, '.selfheal', 'notes.json'), '{"hello":1}');

  const dry = promote({ cwd: dir, sources: ['.'], caches: ['.selfheal'] });
  assert.equal(dry.written, false);
  assert.deepEqual(dry.files, ['src/flow.ts']);
  assert.match(describePromotion(dry, { cwd: dir }), /1 heal in the cache: 1 can move into the source\.[\s\S]*Nothing was changed\. Run again with --write/);
  assert.equal(readFileSync(join(dir, 'src', 'flow.ts'), 'utf8'), SOURCE);
  assert.equal(readFileSync(file, 'utf8'), original);

  // The MCP tool shows the same diff and refuses to look outside the project.
  const tool = createTools({ cwd: dir }).find((item) => item.name === 'promote_heals')!;
  const shown = await tool.run({ sources: ['src'] });
  assert.match((shown.content[0] as { text: string }).text, /^\+ {2}await h\.click\('Export Invoice button', \{ by: 'role', role: 'button', name: 'Download PDF', exact: true \}/m);
  assert.equal((await tool.run({ sources: ['../elsewhere'], write: true })).isError, true);
  assert.equal(readFileSync(join(dir, 'src', 'flow.ts'), 'utf8'), SOURCE);

  const done = promote({ cwd: dir, sources: ['src'], caches: ['.selfheal'], write: true });
  assert.equal(done.written, true);
  assert.ok(readFileSync(join(dir, 'src', 'flow.ts'), 'utf8').includes("await h.click('Export Invoice button', { by: 'role', role: 'button', name: 'Download PDF', exact: true }, { expect: { download: true } });"));
  assert.equal(readFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'utf8'), SOURCE, 'dependencies are never edited');
  const after = CacheFile.parse(JSON.parse(readFileSync(file, 'utf8')));
  const promoted = after.steps['export-invoice-button']!;
  assert.equal(promoted.heal, null);
  assert.deepEqual(promoted.authored, role('Download PDF'));
  assert.deepEqual({ ...promoted.history.at(-1), at: '' }, { at: '', event: 'promoted', from: authored, to: role('Download PDF'), model: null, costUsd: null, note: 'src/flow.ts:6' });
  assert.equal(after.steps['email-field']!.authored, '#email');
  // A second pass finds nothing left to do.
  assert.equal(describePromotion(promote({ cwd: dir, sources: ['src'], caches: ['.selfheal'], write: true }), { cwd: dir }), 'The cache holds no heals: there is nothing to promote.');
});
