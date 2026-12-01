import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stableStringify, stepKey } from '@selfheal/protocol';
import { SelectorCache, deleteCacheEntry } from 'selfheal';

const usage = { inputTokens: 1, outputTokens: 1, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 2 };
const heal = (name: string) => ({ locator: { by: 'role' as const, role: 'button', name, exact: true }, healedAt: '2026-12-01T00:00:00.000Z', provider: 'gemini', model: 'm', costUsd: 0.0004, usage, failure: 'not-found' as const, confidence: 0.9, reason: 'r' });
const seed = { action: 'click' as const, intent: 'Export Invoice button', authored: '#export-invoice' };
const fingerprint = { tag: 'button', role: 'button', name: 'Download PDF', text: 'Download PDF', attrs: {}, column: null };

test('step keys come from the intent and stay stable when lines move', () => {
  assert.equal(stepKey('Export Invoice button', 1), 'export-invoice-button');
  assert.equal(stepKey('Export Invoice button', 2), 'export-invoice-button#2');
  assert.equal(stepKey('  Crème brûlée — order #2!  ', 1), 'creme-brulee-order-2');
  assert.equal(stepKey('???', 1), 'step');
});

test('resolution order is cached heal, then authored selector', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-'));
  const cache = new SelectorCache({ dir, workflow: 'wf', mode: 'readwrite' });
  assert.deepEqual(cache.resolution('export-invoice-button', '#export-invoice'), { cached: null, authored: '#export-invoice' });
  cache.recordHeal('export-invoice-button', seed, heal('Download PDF'), fingerprint);
  const resolution = cache.resolution('export-invoice-button', '#export-invoice');
  assert.equal(resolution.cached?.locator.by, 'role');
  assert.equal(resolution.authored, '#export-invoice');
});

test('a stale heal is dropped and the drop is kept in the history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-'));
  const cache = new SelectorCache({ dir, workflow: 'wf', mode: 'readwrite' });
  cache.recordHeal('k', seed, heal('Download PDF'), fingerprint);
  assert.ok(cache.dropStaleHeal('k', 'the authored selector works again'));
  assert.equal(cache.resolution('k', '#export-invoice').cached, null);
  assert.deepEqual(cache.get('k')!.history.map((item) => item.event), ['healed', 'stale-dropped']);
});

test('the file is human-readable, stable and only written when something changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-'));
  const cache = new SelectorCache({ dir, workflow: 'Export Invoice', mode: 'readwrite' });
  assert.equal(cache.flush(), false, 'nothing to write yet');
  cache.recordHeal('b-step', seed, heal('B'), fingerprint);
  cache.recordHeal('a-step', seed, heal('A'), fingerprint);
  assert.equal(cache.flush(), true);
  const text = readFileSync(cache.file, 'utf8');
  assert.ok(cache.file.endsWith('export-invoice.json'));
  assert.ok(text.indexOf('"a-step"') < text.indexOf('"b-step"'), 'keys are sorted');
  assert.equal(text, stableStringify(JSON.parse(text)), 'the file round-trips byte for byte');
  assert.equal(cache.flush(), false, 'an unchanged cache is not rewritten');
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'no temporary files are left behind');
  const again = new SelectorCache({ dir, workflow: 'Export Invoice', mode: 'readwrite' });
  assert.equal(again.resolution('a-step', '#x').cached?.locator.by, 'role');
  assert.equal(again.flush(), false, 'loading and flushing does not touch the file');
});

test('readonly mode uses heals but never writes; off ignores the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-'));
  const writer = new SelectorCache({ dir, workflow: 'wf', mode: 'readwrite' });
  writer.recordHeal('k', seed, heal('A'), fingerprint);
  writer.flush();
  const before = readFileSync(writer.file, 'utf8');
  const reader = new SelectorCache({ dir, workflow: 'wf', mode: 'readonly' });
  assert.ok(reader.resolution('k', '#x').cached);
  reader.recordHeal('k2', seed, heal('B'), fingerprint);
  assert.equal(reader.flush(), false);
  assert.equal(readFileSync(writer.file, 'utf8'), before);
  assert.equal(new SelectorCache({ dir, workflow: 'wf', mode: 'off' }).resolution('k', '#x').cached, null);
});

test('a broken cache file is reported, not silently replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-'));
  writeFileSync(join(dir, 'wf.json'), '{"version":1,"workflow":"wf","steps":{"k":{"heal":"nonsense"}},"handlers":[]}');
  assert.throws(() => new SelectorCache({ dir, workflow: 'wf', mode: 'readwrite' }), /not valid/);
});

test('an entry can be deleted from the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-'));
  const cache = new SelectorCache({ dir, workflow: 'wf', mode: 'readwrite' });
  cache.recordHeal('k', seed, heal('A'), fingerprint);
  cache.flush();
  assert.equal(deleteCacheEntry(cache.file, 'k', 'heal'), true);
  assert.equal(new SelectorCache({ dir, workflow: 'wf', mode: 'readwrite' }).resolution('k', '#x').cached, null);
  assert.equal(deleteCacheEntry(cache.file, 'k', 'heal'), false);
});
