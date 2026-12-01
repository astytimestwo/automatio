import { type Usage, ZERO_USAGE } from '@selfheal/protocol';
import { z } from 'zod';

/**
 * Prices are US dollars per million tokens. They are data, not knowledge: each entry
 * records where and when it was read, and users can override the table in config.
 */
export const ModelPrice = z.object({
  inputPerMTok: z.number().nonnegative(),
  /** Applies to visible output and to reasoning tokens. */
  outputPerMTok: z.number().nonnegative(),
  /** Cached input, when the provider bills it differently. Defaults to the input price. */
  cachedInputPerMTok: z.number().nonnegative().optional(),
  source: z.string(),
  asOf: z.string(),
  /**
   * How to ask this model for the least reasoning. `omit` sends no setting (the
   * model's default is already off); any other value is sent as the thinking level.
   */
  thinking: z.enum(['omit', 'minimal', 'low']).default('omit'),
  /** Per-image resolution setting, for models that bill images by a fixed token count. */
  imageResolution: z.enum(['low', 'medium', 'high']).optional(),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

const SOURCE = 'https://aistudio.google.com/docs/pricing';
const AS_OF = '2026-12-01';

/**
 * Gemini Developer API, standard paid tier, read from Google's pricing page on the
 * date in `asOf`. The output price is stated there to include thinking tokens.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  'gemini-2.5-flash-lite': { inputPerMTok: 0.1, outputPerMTok: 0.4, source: SOURCE, asOf: AS_OF, thinking: 'omit' },
  'gemini-3.1-flash-lite': { inputPerMTok: 0.25, outputPerMTok: 1.5, source: SOURCE, asOf: AS_OF, thinking: 'minimal', imageResolution: 'medium' },
  'gemini-3.5-flash-lite': { inputPerMTok: 0.3, outputPerMTok: 2.5, source: SOURCE, asOf: AS_OF, thinking: 'minimal', imageResolution: 'medium' },
};

/** The cheapest listed model that accepts images and returns structured JSON. */
export const DEFAULT_MODEL = 'gemini-2.5-flash-lite';

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thoughtTokens: a.thoughtTokens + b.thoughtTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    toolTokens: a.toolTokens + b.toolTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/**
 * Cost of one call from the usage the API returned.
 *
 * - `inputTokens` is the whole prompt. The cached part of it is billed at the cached
 *   price, the rest at the input price.
 * - Tool-use prompt tokens are input.
 * - Output and reasoning tokens are both billed at the output price.
 */
export function costOf(usage: Usage, price: ModelPrice): number {
  const cached = Math.min(usage.cachedTokens, usage.inputTokens);
  const freshInput = usage.inputTokens - cached + usage.toolTokens;
  const cachedPrice = price.cachedInputPerMTok ?? price.inputPerMTok;
  const dollars = (freshInput * price.inputPerMTok + cached * cachedPrice + (usage.outputTokens + usage.thoughtTokens) * price.outputPerMTok) / 1_000_000;
  // Round to a tenth of a millionth of a dollar to keep float noise out of files.
  return Math.round(dollars * 1e7) / 1e7;
}

export class UnknownModelPriceError extends Error {
  constructor(model: string) {
    super(`No price is configured for model "${model}". Add it under "prices" in the options (input and output price per million tokens, with the source and date), so that costs are never guessed.`);
    this.name = 'UnknownModelPriceError';
  }
}

export function priceFor(model: string, prices: Record<string, ModelPrice>): ModelPrice {
  const price = prices[model];
  if (!price) throw new UnknownModelPriceError(model);
  return price;
}

export interface BudgetLimits {
  maxRunUsd: number;
  maxHealsPerRun: number;
  maxAttemptsPerStep: number;
}

/** Tracks spend for one run and decides whether another model call is allowed. */
export class CostLedger {
  private readonly limits: BudgetLimits;
  runCostUsd = 0;
  llmCalls = 0;
  /** Steps that entered healing. */
  heals = 0;
  usage: Usage = { ...ZERO_USAGE };
  /** Cost of the most expensive call so far: the estimate for the next one. */
  private largestCallUsd = 0;

  constructor(limits: BudgetLimits) {
    this.limits = limits;
  }

  /** Called once per step that starts healing. Returns a reason when the run's heal count is used up. */
  admitHeal(): string | null {
    if (this.heals >= this.limits.maxHealsPerRun) {
      return `heal limit reached: ${this.heals} step${this.heals === 1 ? '' : 's'} already entered healing in this run (maxHealsPerRun = ${this.limits.maxHealsPerRun})`;
    }
    this.heals += 1;
    return null;
  }

  /**
   * Called before each model call. `estimateUsd` is what the call is expected to
   * cost; the call is refused when it could take the run over the cap.
   */
  admitCall(estimateUsd: number): string | null {
    const expected = Math.max(estimateUsd, this.largestCallUsd);
    if (this.runCostUsd + expected > this.limits.maxRunUsd + 1e-12) {
      return `spend cap reached: $${this.runCostUsd.toFixed(4)} spent, next call estimated at $${expected.toFixed(4)}, cap is $${this.limits.maxRunUsd.toFixed(4)} (maxRunUsd)`;
    }
    return null;
  }

  record(usage: Usage, costUsd: number): void {
    this.llmCalls += 1;
    this.usage = addUsage(this.usage, usage);
    this.runCostUsd = Math.round((this.runCostUsd + costUsd) * 1e7) / 1e7;
    this.largestCallUsd = Math.max(this.largestCallUsd, costUsd);
  }
}

/** Rough token estimate for budgeting before a call: text by length, plus the image. */
export function estimateCallUsd(treeChars: number, imageTokens: number, price: ModelPrice): number {
  const inputTokens = Math.ceil(treeChars / 3) + imageTokens + 600;
  const outputTokens = 200;
  return (inputTokens * price.inputPerMTok + outputTokens * price.outputPerMTok) / 1_000_000;
}
