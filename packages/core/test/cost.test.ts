import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CostLedger, DEFAULT_MODEL, DEFAULT_PRICES, costOf, priceFor } from 'selfheal';
import { usageFromInteraction } from 'selfheal/testing';

const price = { inputPerMTok: 0.1, outputPerMTok: 0.4, source: 'test', asOf: '2026-12-01', thinking: 'omit' as const };

test('cost is usage times price, with every billed category counted', () => {
  const usage = { inputTokens: 3000, outputTokens: 80, thoughtTokens: 120, cachedTokens: 0, toolTokens: 0, totalTokens: 3200 };
  // 3000 * 0.10 / 1e6 + (80 + 120) * 0.40 / 1e6
  assert.equal(costOf(usage, price), 0.00038);
});

test('reasoning tokens are billed at the output price', () => {
  const without = costOf({ inputTokens: 1000, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 1100 }, price);
  const withThoughts = costOf({ inputTokens: 1000, outputTokens: 100, thoughtTokens: 500, cachedTokens: 0, toolTokens: 0, totalTokens: 1600 }, price);
  assert.equal(Math.round((withThoughts - without) * 1e7), Math.round(((500 * 0.4) / 1e6) * 1e7));
});

test('cached input uses the cached price when one is configured', () => {
  const usage = { inputTokens: 2000, outputTokens: 0, thoughtTokens: 0, cachedTokens: 1500, toolTokens: 0, totalTokens: 2000 };
  assert.equal(costOf(usage, { ...price, cachedInputPerMTok: 0.025 }), Math.round(((500 * 0.1 + 1500 * 0.025) / 1e6) * 1e7) / 1e7);
});

test('a deterministic step costs nothing', () => {
  assert.equal(costOf({ inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 0 }, price), 0);
});

test('an unknown model is refused instead of priced by guess', () => {
  assert.throws(() => priceFor('some-new-model', DEFAULT_PRICES), /No price is configured/);
  assert.ok(priceFor(DEFAULT_MODEL, DEFAULT_PRICES).source.startsWith('https://'));
  for (const entry of Object.values(DEFAULT_PRICES)) assert.match(entry.asOf, /^\d{4}-\d{2}-\d{2}$/);
});

test('the heal count limit stops healing', () => {
  const ledger = new CostLedger({ maxRunUsd: 1, maxHealsPerRun: 2, maxAttemptsPerStep: 2 });
  assert.equal(ledger.admitHeal(), null);
  assert.equal(ledger.admitHeal(), null);
  assert.match(ledger.admitHeal() ?? '', /heal limit reached/);
});

test('the spend cap refuses a call that could exceed it', () => {
  const ledger = new CostLedger({ maxRunUsd: 0.001, maxHealsPerRun: 10, maxAttemptsPerStep: 2 });
  assert.equal(ledger.admitCall(0.0004), null);
  ledger.record({ inputTokens: 4000, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 4000 }, 0.0004);
  assert.equal(ledger.admitCall(0.0004), null);
  ledger.record({ inputTokens: 4000, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 4000 }, 0.0004);
  assert.match(ledger.admitCall(0.0004) ?? '', /spend cap reached/);
  assert.equal(ledger.runCostUsd, 0.0008);
  assert.equal(ledger.llmCalls, 2);
});

test('provider usage maps onto the engine categories', () => {
  const usage = usageFromInteraction({ total_input_tokens: 2500, total_output_tokens: 60, total_thought_tokens: 40, total_cached_tokens: 10, total_tool_use_tokens: 0, total_tokens: 2600 });
  assert.deepEqual(usage, { inputTokens: 2500, outputTokens: 60, thoughtTokens: 40, cachedTokens: 10, toolTokens: 0, totalTokens: 2600 });
  assert.equal(usageFromInteraction(undefined).totalTokens, 0);
});
