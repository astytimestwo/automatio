import type { SelfhealOptions } from './config.ts';
import type { Driver } from './driver.ts';
import { Session } from './engine.ts';
import { type PlaywrightPageLike, isPlaywrightPage, playwrightDriver } from './playwright.ts';

/**
 * Wraps a page for one run of one workflow.
 *
 * ```ts
 * const h = await selfheal(page, { workflow: 'nightly-report' });
 * await h.click('Sign in button', 'button.login-submit', { expect: { url: /dashboard/ } });
 * await h.done();
 * ```
 *
 * The page itself stays usable; actions taken on it directly are not healed.
 */
export async function selfheal(page: PlaywrightPageLike | Driver, options: SelfhealOptions): Promise<Session> {
  let driver: Driver;
  if (isPlaywrightPage(page)) driver = playwrightDriver(page);
  else if (page && typeof (page as Driver).query === 'function' && typeof (page as Driver).cdp === 'function') driver = page as Driver;
  else throw new TypeError('selfheal() needs a Playwright Page (Chromium) or a Driver.');
  const session = new Session(driver, options);
  await session.start();
  return session;
}

export { Session } from './engine.ts';
export type { AttemptOutcome, Candidate, RunResult, StepOptions, StepSummary } from './engine.ts';
export type { GateRequest, HealProposal, Hooks, SelfhealOptions, ResolvedOptions } from './config.ts';
export type { Expectation } from './expect.ts';
export type { ExtractSpec, FieldSpec } from './extract.ts';
export { parseNumber, headerMismatches } from './extract.ts';
export { StepError, ExtractionError, AbortError, RunFinishedError } from './errors.ts';
export type { StepDiagnostics } from './errors.ts';
export { ActionError } from './driver.ts';
export type { ActionSpec, CdpSession, DownloadInfo, DownloadWatch, Driver, ElementQuery } from './driver.ts';
export { playwrightDriver, isPlaywrightPage } from './playwright.ts';
export type { PlaywrightPageLike } from './playwright.ts';
export type { ExtractAnswer, HealProvider, HealRequest, HealResult, TargetAnswer } from './healer/provider.ts';
export { ProviderError, checkExtractAnswer, checkTargetAnswer } from './healer/provider.ts';
export { GeminiProvider, geminiSmokeTest } from './providers/gemini.ts';
export { OpenAiCompatibleProvider, usageFromChat } from './providers/openai-compatible.ts';
export type { OpenAiCompatibleOptions } from './providers/openai-compatible.ts';
export { AgentProvider } from './providers/agent.ts';
export type { AgentProviderOptions } from './providers/agent.ts';
export { CommandProvider } from './providers/command.ts';
export type { CommandProviderOptions } from './providers/command.ts';
export { providerFromEnvironment } from './providers/select.ts';
export { DEFAULT_MODEL, DEFAULT_PRICES, CostLedger, costOf, priceFor } from './cost.ts';
export type { ModelPrice } from './cost.ts';
export { SelectorCache, deleteCacheEntry, writeAtomic } from './cache.ts';
export { Redactor } from './redact.ts';
export { DEFAULT_RISK, decideGate, describeNextAction } from './risk.ts';
export { looksGenerated, targetCandidates, itemCandidates, fieldCandidates } from './locators.ts';
export { classify } from './probe.ts';
export { toCdpInput } from './input.ts';
export { lineReporter } from './reporter.ts';
export type { EventConsumer, Frame } from './bus.ts';
