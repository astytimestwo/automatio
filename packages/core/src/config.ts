import { BRAND, readEnv } from '@selfheal/protocol';
import { z } from 'zod';
import type { HealProvider } from './healer/provider.ts';
import { DEFAULT_PRICES, ModelPrice } from './cost.ts';
import { DEFAULT_RISK } from './risk.ts';

export const RiskOptions = z.object({
  /** Turn the deterministic risk heuristics off. Steps marked `risk: 'high'` are still gated. */
  heuristics: z.boolean().default(true),
  /** Accessible-name patterns (regular expression sources, case-insensitive) that gate a click. */
  namePatterns: z.array(z.string()).default(DEFAULT_RISK.namePatterns),
  paymentFieldPatterns: z.array(z.string()).default(DEFAULT_RISK.paymentFieldPatterns),
  captchaSelectors: z.array(z.string()).default(DEFAULT_RISK.captchaSelectors),
  captchaFramePatterns: z.array(z.string()).default(DEFAULT_RISK.captchaFramePatterns),
  /**
   * What a gate does when no debugger is attached, so no human can answer.
   * `fail` (default) fails the step with a clear message. `proceed` performs the
   * step. `skip` skips it. A CAPTCHA always fails: it is never solved or bypassed.
   */
  unattended: z.enum(['fail', 'proceed', 'skip']).default('fail'),
});

export const Options = z.object({
  /** Names the cache file and prefixes every step key. Required. */
  workflow: z.string().min(1),

  /** `auto`: heal when a provider and key are available. `off`: never call a model. */
  heal: z.enum(['auto', 'off']).default('auto'),
  /** Model id. Defaults to the cheapest model in the price table that takes images and returns JSON. */
  model: z.string().optional(),
  /** API key for the built-in Gemini provider. Defaults to the GEMINI_API_KEY environment variable. */
  apiKey: z.string().optional(),
  /** `never` sends only the accessibility tree to the model, no screenshot. */
  vision: z.enum(['auto', 'never']).default('auto'),
  /** CSS selectors whose elements are blacked out of screenshots and dropped from the tree. */
  redact: z.array(z.string()).default([]),
  /** Attributes treated as test ids when building a replacement locator. */
  testIdAttributes: z.array(z.string()).default(['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy']),
  /** Heals below this model confidence are treated as "unsure". */
  minConfidence: z.number().min(0).max(1).default(0.5),

  timeouts: z
    .object({
      /**
       * How long a step waits for its target before the failure is classified, while
       * the page is quiet. Too short and slow pages pay for heals; too long and
       * recovery drags.
       */
      detectMs: z.number().int().positive().default(2500),
      /** Upper bound on detection when the page keeps loading (requests in flight). */
      detectMaxMs: z.number().int().positive().default(10000),
      /** Time allowed for the action itself once the target is ready. */
      actionMs: z.number().int().positive().default(5000),
      /** Time allowed for a post-condition to become true. */
      expectMs: z.number().int().positive().default(5000),
      /**
       * Whole-step limit, as in plain Playwright. When healing is off or
       * unavailable, a step waits this long before failing, so adopting the
       * library never fails a step that plain Playwright would have passed.
       */
      stepMs: z.number().int().positive().default(30000),
      navigationMs: z.number().int().positive().default(30000),
      /** Model call timeout. */
      modelMs: z.number().int().positive().default(20000),
    })
    .prefault({}),

  budget: z
    .object({
      /** Spend cap per run, in US dollars. Healing stops when the next call could exceed it. */
      maxRunUsd: z.number().nonnegative().default(0.05),
      /** Maximum number of steps that may enter healing in one run. */
      maxHealsPerRun: z.number().int().nonnegative().default(10),
      /** Model attempts per step. */
      maxAttemptsPerStep: z.number().int().positive().default(2),
    })
    .prefault({}),

  context: z
    .object({
      /** Size cap on the accessibility tree text sent to the model. */
      maxTreeChars: z.number().int().positive().default(9000),
      maxRefs: z.number().int().positive().default(220),
      /** Longest side of the screenshot sent to the model, in pixels. */
      maxImagePx: z.number().int().positive().default(1024),
      /** Screenshot covers at most this many viewport heights of the page. */
      maxImageViewports: z.number().positive().default(2),
      jpegQuality: z.number().int().min(20).max(100).default(60),
    })
    .prefault({}),

  cache: z
    .object({
      /** Directory holding the per-workflow cache files. Meant to be committed. */
      dir: z.string().default(BRAND.dir),
      /** `readonly` uses cached heals but never writes. */
      mode: z.enum(['readwrite', 'readonly', 'off']).default('readwrite'),
    })
    .prefault({}),

  trace: z
    .object({
      enabled: z.boolean().default(true),
      /** Directory for run traces. Defaults to `<cache dir>/traces`. */
      dir: z.string().optional(),
      /** Minimum time between saved frames. */
      frameIntervalMs: z.number().int().nonnegative().default(200),
      maxFrames: z.number().int().nonnegative().default(1500),
      /** Older traces beyond this count are deleted when a run starts. */
      keep: z.number().int().positive().default(30),
    })
    .prefault({}),

  risk: RiskOptions.prefault({}),

  /** `line` prints one line per step to stderr. */
  reporter: z.enum(['line', 'none']).default('line'),

  /** Model prices, per million tokens. Extend or override the built-in table. */
  prices: z.record(z.string(), ModelPrice).default({}),

  debugger: z
    .object({
      /** WebSocket URL of a running debugger. Defaults to the value the debugger sets when it spawns the script. */
      url: z.string().optional(),
      token: z.string().optional(),
      screencast: z
        .object({
          quality: z.number().int().min(10).max(100).default(60),
          maxWidth: z.number().int().positive().optional(),
          maxHeight: z.number().int().positive().optional(),
        })
        .prefault({}),
    })
    .prefault({}),
});

export type ResolvedOptions = z.infer<typeof Options>;

/** What a user passes to `selfheal()`. Everything except `workflow` is optional. */
/** What a heal looks like to the `approveHeal` hook. */
export interface HealProposal {
  workflow: string;
  stepKey: string;
  intent: string;
  action: string;
  authored: string | null;
  locator: import('@selfheal/protocol').LocatorDescriptor;
  fragile: boolean;
  reason: string;
  confidence: number | null;
  costUsd: number;
  provider: string;
  model: string;
}

/** What a gate looks like to the `onGate` hook. */
export interface GateRequest {
  workflow: string;
  stepKey: string;
  intent: string;
  action: string;
  reason: import('@selfheal/protocol').GateReason;
  detail: string;
  /** What the engine will do if the answer is `proceed`. */
  next: string;
  /** True when a debugger is attached, so a human could answer instead. */
  attended: boolean;
}

/**
 * Hooks let the surrounding program (a CI policy, an agent harness) take part in
 * the two decisions that otherwise belong to a person.
 */
export interface Hooks {
  /**
   * Called after a heal has passed validation and before it is written to the cache.
   * Return false to use the heal for this run only and keep it out of the cache file.
   */
  approveHeal?: (proposal: HealProposal) => boolean | Promise<boolean>;
  /**
   * Called when a step is gated for risk. Return `proceed`, `skip` or `fail` to
   * answer without a human, or nothing to fall back to the normal behaviour.
   * It is never called for a CAPTCHA: those always go to a human.
   */
  onGate?: (gate: GateRequest) => 'proceed' | 'skip' | 'fail' | undefined | void | Promise<'proceed' | 'skip' | 'fail' | undefined | void>;
}

export type SelfhealOptions = z.input<typeof Options> & {
  /** A custom model provider. Overrides the provider chosen from the environment. */
  provider?: HealProvider;
  /** Extra event consumers, called for every engine event. */
  onEvent?: (event: import('@selfheal/protocol').EngineEvent) => void;
  hooks?: Hooks;
};

export function resolveOptions(input: SelfhealOptions): ResolvedOptions {
  const { provider: _provider, onEvent: _onEvent, hooks: _hooks, ...rest } = input;
  const parsed = Options.parse(rest);
  const healEnv = readEnv('HEAL');
  if (healEnv === 'off' || healEnv === '0' || healEnv === 'false') parsed.heal = 'off';
  const cacheDirEnv = readEnv('CACHE_DIR');
  if (cacheDirEnv && input.cache?.dir === undefined) parsed.cache.dir = cacheDirEnv;
  const traceDirEnv = readEnv('TRACE_DIR');
  if (traceDirEnv && input.trace?.dir === undefined) parsed.trace.dir = traceDirEnv;
  const modelEnv = readEnv('MODEL');
  if (modelEnv && input.model === undefined) parsed.model = modelEnv;
  parsed.prices = { ...DEFAULT_PRICES, ...parsed.prices };
  return parsed;
}
