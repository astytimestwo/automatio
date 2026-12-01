import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { type ChaosAggregate, type ChaosRow, type ChaosRunResult, type EngineEvent, type Scoreboard, formatUsd } from '@selfheal/protocol';
import { chromium } from 'playwright';
import { DEFAULT_MODEL, DEFAULT_PRICES, type HealProvider, StepError, selfheal } from 'selfheal';
import { chromiumLaunchOptions } from './browser.ts';
import { ACCOUNT } from './portal/data.ts';
import { startPortal } from './portal/server.ts';
import { DEV_SEEDS, HELD_OUT_SEEDS, SCENARIOS, SEEDS_USED_IN_DEVELOPMENT, type Scenario } from './scenarios.ts';
import { judge, meetsExpectation, percentile } from './scoring.ts';
import { billingOpsWorkflow } from './workflows/billing.ts';

export interface SuiteOptions {
  scenarios?: number[];
  seeds?: number[];
  /** Directory for per-scenario caches, traces and the results files. */
  outDir: string;
  /**
   * A test adapter instead of the real model. The resulting scoreboard is marked as
   * not measured and is written under a different file name.
   */
  provider?: HealProvider;
  /**
   * Set when `provider` is a real healer (an agent answering through MCP, another
   * model API) rather than a test adapter. The scoreboard then counts as measured.
   */
  measured?: boolean;
  model?: string;
  concurrency?: number;
  onUpdate?: (scoreboard: Scoreboard) => void;
  isStopped?: () => boolean;
}

type Browser = Awaited<ReturnType<typeof chromium.launch>>;

function emptyResult(): ChaosRunResult {
  return { status: 'error', groundTruth: { ok: false, detail: '' }, output: { ok: false, detail: '' }, durationMs: 0, heals: 0, healedSteps: 0, llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, detectMs: [], recoveryMs: [], failedStep: null, error: null, traceDir: null };
}

/** One run of the workflow against one mutated portal, scored from the portal's record. */
async function runOnce(browser: Browser, scenario: Scenario, seed: number, dir: string, phase: 'cold' | 'warm', options: SuiteOptions): Promise<ChaosRunResult> {
  const result = emptyResult();
  const started = Date.now();
  const portal = await startPortal({ mutations: scenario.mutations, seed });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, acceptDownloads: true });
  const events: EngineEvent[] = [];
  let output: unknown;
  let threw = false;
  let failedStepKey: string | null = null;
  try {
    const page = await context.newPage();
    const h = await selfheal(page, {
      workflow: 'billing-ops',
      cache: { dir: join(dir, 'cache') },
      trace: { dir: join(dir, 'traces', phase), keep: 3 },
      reporter: 'none',
      // Shorter than the 30 s default so that the negative controls do not dominate the suite's run time.
      timeouts: { stepMs: 12000 },
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
      onEvent: (event) => void events.push(event),
    });
    result.traceDir = h.trace?.dir ?? null;
    try {
      output = await billingOpsWorkflow(h, portal.url, { email: ACCOUNT.email, password: ACCOUNT.password });
      await h.done();
    } catch (error) {
      threw = true;
      failedStepKey = error instanceof StepError ? error.diagnostics.stepKey : null;
      result.error = String((error as Error).message).split('\n')[0] ?? 'failed';
      const outputs = (await h.done().catch(() => null))?.outputs;
      output = outputs ? outputs['invoice-table-rows'] : undefined;
    }
    // Beacons from the page (menu toggles and the like) are asynchronous; give them a moment to arrive.
    await new Promise((done) => setTimeout(done, 250));
    const verdict = judge(scenario, { log: portal.log(), output, threw, failedStepKey });
    result.status = verdict.status;
    result.groundTruth = verdict.groundTruth;
    result.output = verdict.output;
    result.failedStep = failedStepKey;
  } catch (error) {
    result.status = 'error';
    result.error = String((error as Error).message).split('\n')[0] ?? 'error';
  } finally {
    await context.close().catch(() => undefined);
    await portal.stop();
  }
  for (const event of events) {
    if (event.type === 'heal.finished') {
      result.llmCalls += event.usage.totalTokens > 0 || event.modelMs > 0 ? 1 : 0;
      result.inputTokens += event.usage.inputTokens;
      result.outputTokens += event.usage.outputTokens + event.usage.thoughtTokens;
    }
    if (event.type === 'step.finished') {
      if (event.status === 'healed') {
        result.healedSteps += 1;
        if (event.detectMs !== null) result.detectMs.push(Math.round(event.detectMs));
        if (event.recoveryMs !== null) result.recoveryMs.push(Math.round(event.recoveryMs));
      }
    }
    if (event.type === 'run.finished') {
      result.costUsd = event.costUsd;
      result.heals = event.heals;
      result.llmCalls = event.llmCalls;
    }
  }
  result.durationMs = Date.now() - started;
  return result;
}

export function aggregate(rows: ChaosRow[], group: 'dev' | 'held-out' | 'all'): ChaosAggregate {
  const selected = rows.filter((row) => (group === 'all' ? true : row.seedGroup === group) && row.cold !== null);
  const scenarioOf = (row: ChaosRow) => ({ expected: row.expected });
  const successes = selected.filter((row) => meetsExpectation(scenarioOf(row), row.cold!.status as never)).length;
  const runs = selected.flatMap((row) => [row.cold, row.warm].filter((run): run is ChaosRunResult => run !== null));
  const falseHeals = runs.filter((run) => run.status === 'false-heal').length;
  const recovery = selected.flatMap((row) => row.cold!.recoveryMs);
  const detect = selected.flatMap((row) => row.cold!.detectMs);
  const coldCost = selected.reduce((sum, row) => sum + row.cold!.costUsd, 0);
  const healedRuns = selected.filter((row) => row.cold!.llmCalls > 0);
  const warm = selected.filter((row) => row.warm !== null);
  return {
    seedGroup: group,
    scenarios: selected.length,
    successes,
    successRate: selected.length === 0 ? 0 : successes / selected.length,
    falseHeals,
    falseHealRate: runs.length === 0 ? 0 : falseHeals / runs.length,
    recoveryP50Ms: percentile(recovery, 50),
    recoveryP95Ms: percentile(recovery, 95),
    detectP50Ms: percentile(detect, 50),
    detectP95Ms: percentile(detect, 95),
    coldLlmCalls: selected.reduce((sum, row) => sum + row.cold!.llmCalls, 0),
    coldCostUsd: Math.round(coldCost * 1e7) / 1e7,
    coldCostPerRunUsd: selected.length === 0 ? 0 : Math.round((coldCost / selected.length) * 1e7) / 1e7,
    coldCostPerHealedRunUsd: healedRuns.length === 0 ? null : Math.round((healedRuns.reduce((sum, row) => sum + row.cold!.costUsd, 0) / healedRuns.length) * 1e7) / 1e7,
    warmLlmCalls: warm.reduce((sum, row) => sum + row.warm!.llmCalls, 0),
    // A scenario that fails cleanly has nothing to cache, so its warm run asks the model again.
    warmLlmCallsAfterPass: warm.filter((row) => row.cold!.status === 'pass').reduce((sum, row) => sum + row.warm!.llmCalls, 0),
    warmCostUsd: Math.round(warm.reduce((sum, row) => sum + row.warm!.costUsd, 0) * 1e7) / 1e7,
    warmSuccesses: warm.filter((row) => meetsExpectation(scenarioOf(row), row.warm!.status as never)).length,
  };
}

/**
 * Runs every scenario cold (empty cache), then warm (reusing the cache the cold run
 * produced). Every scenario and seed gets its own cache directory.
 */
export async function runSuite(options: SuiteOptions): Promise<Scoreboard> {
  const scenarios = options.scenarios ? SCENARIOS.filter((scenario) => options.scenarios!.includes(scenario.id)) : SCENARIOS;
  const seeds = options.seeds ?? [...DEV_SEEDS, ...HELD_OUT_SEEDS];
  const outDir = resolve(options.outDir);
  const runsDir = join(outDir, 'runs');
  rmSync(runsDir, { recursive: true, force: true });
  mkdirSync(runsDir, { recursive: true });

  const measured = options.measured ?? !options.provider;
  const costReported = options.provider?.costReporting !== 'none';
  const model = options.provider?.model ?? options.model ?? process.env.SELFHEAL_MODEL ?? DEFAULT_MODEL;
  const price = DEFAULT_PRICES[model];
  const rows: ChaosRow[] = [];
  for (const seed of seeds) {
    for (const scenario of scenarios) {
      rows.push({ id: scenario.id, name: scenario.name, description: scenario.description, seed, seedGroup: SEEDS_USED_IN_DEVELOPMENT.includes(seed) ? 'dev' : 'held-out', expected: scenario.expected, state: 'queued', cold: null, warm: null });
    }
  }
  const scoreboard: Scoreboard = {
    measured,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    provider: options.provider?.name ?? 'gemini',
    model,
    prices: measured && costReported && price ? { inputPerMTok: price.inputPerMTok, outputPerMTok: price.outputPerMTok, source: price.source, asOf: price.asOf } : null,
    costReported,
    machine: `${platform()} ${arch()}, ${cpus().length} cores, ${cpus()[0]?.model ?? 'unknown CPU'}`,
    rows,
    aggregates: [],
  };
  const publish = () => {
    scoreboard.aggregates = (['dev', 'held-out', 'all'] as const).map((group) => aggregate(rows, group)).filter((item) => item.scenarios > 0);
    options.onUpdate?.(scoreboard);
  };
  publish();

  const browser = await chromium.launch(chromiumLaunchOptions());
  try {
    let next = 0;
    const worker = async () => {
      for (;;) {
        if (options.isStopped?.()) return;
        const row = rows[next++];
        if (!row) return;
        const scenario = scenarios.find((item) => item.id === row.id)!;
        const dir = join(runsDir, `${String(scenario.id).padStart(2, '0')}-seed${row.seed}`);
        row.state = 'cold';
        publish();
        row.cold = await runOnce(browser, scenario, row.seed, dir, 'cold', options);
        row.state = 'warm';
        publish();
        row.warm = await runOnce(browser, scenario, row.seed, dir, 'warm', options);
        row.state = 'done';
        publish();
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 2) }, worker));
  } finally {
    await browser.close().catch(() => undefined);
  }
  scoreboard.finishedAt = new Date().toISOString();
  // An agent names its model in its answers; record what it said.
  if (options.provider) scoreboard.model = options.provider.model;
  publish();

  const stem = measured ? 'scoreboard' : 'dev-scoreboard-NOT-MEASURED';
  writeFileSync(join(outDir, `${stem}.json`), `${JSON.stringify(scoreboard, null, 2)}\n`);
  writeFileSync(join(outDir, `${stem}.md`), scoreboardMarkdown(scoreboard));
  return scoreboard;
}

const ms = (value: number | null): string => (value === null ? '–' : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`);
const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
const mark = (row: ChaosRow, run: ChaosRunResult | null): string => {
  if (!run) return '…';
  const ok = meetsExpectation({ expected: row.expected }, run.status as never);
  return `${ok ? '✓' : '✗'} ${run.status}`;
};

/** The scoreboard as a Markdown document. Every number in it comes from the runs it describes. */
export function scoreboardMarkdown(scoreboard: Scoreboard): string {
  const lines: string[] = [];
  // Unknown cost is written as n/r (not reported), never as zero.
  const usd = (value: number): string => (scoreboard.costReported === false ? 'n/r' : formatUsd(value));
  if (!scoreboard.measured) {
    lines.push('> **NOT A MEASUREMENT.** This run used a test adapter instead of a model. It exercises the pipeline; its numbers say nothing about healing quality, latency or cost.', '');
  } else if (scoreboard.costReported === false) {
    lines.push('> Healed by an agent through the agent path (MCP tools or the `agent` commands). An agent does not report token usage, so every cost shown is **unknown, not zero**, and recovery time includes the agent\'s own turn time.', '');
  }
  lines.push(`Model: \`${scoreboard.model}\` (${scoreboard.provider})${scoreboard.prices ? ` at $${scoreboard.prices.inputPerMTok} input / $${scoreboard.prices.outputPerMTok} output per 1M tokens (${scoreboard.prices.source}, read ${scoreboard.prices.asOf})` : ''}  `);
  lines.push(`Run: ${scoreboard.startedAt}${scoreboard.finishedAt ? ` to ${scoreboard.finishedAt}` : ' (in progress)'} on ${scoreboard.machine}`, '');
  lines.push('| Seeds | Scenarios | Healing success | False heals | Recovery p50 | Recovery p95 | Detection p50 | Detection p95 | Cold LLM calls | Cold cost per run | Cold cost per healed run | Warm LLM calls after a pass | Warm LLM calls, all | Warm cost |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const item of scoreboard.aggregates) {
    lines.push(
      `| ${item.seedGroup} | ${item.scenarios} | ${item.successes}/${item.scenarios} (${pct(item.successRate)}) | ${item.falseHeals} (${pct(item.falseHealRate)}) | ${ms(item.recoveryP50Ms)} | ${ms(item.recoveryP95Ms)} | ${ms(item.detectP50Ms)} | ${ms(item.detectP95Ms)} | ${item.coldLlmCalls} | ${usd(item.coldCostPerRunUsd)} | ${item.coldCostPerHealedRunUsd === null ? '–' : usd(item.coldCostPerHealedRunUsd)} | ${item.warmLlmCallsAfterPass} | ${item.warmLlmCalls} | ${usd(item.warmCostUsd)} |`,
    );
  }
  lines.push('', 'Recovery is measured from "failure detected" to "step completed". Detection (step start to failure classified) is shown separately. Negative controls count as successes when they fail cleanly. A scenario that fails cleanly has nothing to cache, so its warm run calls the model again; "warm LLM calls after a pass" counts only scenarios whose cold run passed, and that is the number expected to be zero.', '');
  for (const group of ['dev', 'held-out'] as const) {
    const rows = scoreboard.rows.filter((row) => row.seedGroup === group);
    if (rows.length === 0) continue;
    lines.push(`### ${group === 'dev' ? 'Seeds used during development' : 'Held-out seeds'}`, '');
    lines.push('| # | Scenario | Seed | Expected | Cold | Heals | LLM calls | Tokens in / out | Cold cost | Recovery | Detection | Warm | Warm LLM calls | Warm cost | Notes |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const row of rows) {
      const cold = row.cold;
      const warm = row.warm;
      const note = cold && !meetsExpectation({ expected: row.expected }, cold.status as never) ? (cold.status === 'false-heal' ? cold.groundTruth.detail || cold.output.detail : (cold.error ?? cold.groundTruth.detail)) : '';
      lines.push(
        `| ${row.id} | ${row.name} | ${row.seed} | ${row.expected} | ${mark(row, cold)} | ${cold?.healedSteps ?? ''} | ${cold?.llmCalls ?? ''} | ${cold ? (scoreboard.costReported === false ? 'n/r' : `${cold.inputTokens} / ${cold.outputTokens}`) : ''} | ${cold ? usd(cold.costUsd) : ''} | ${cold ? cold.recoveryMs.map((value) => ms(value)).join(', ') || '–' : ''} | ${cold ? cold.detectMs.map((value) => ms(value)).join(', ') || '–' : ''} | ${mark(row, warm)} | ${warm?.llmCalls ?? ''} | ${warm ? usd(warm.costUsd) : ''} | ${note.replace(/\|/g, '\\|').slice(0, 160)} |`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}
