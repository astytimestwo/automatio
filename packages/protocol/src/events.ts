import { z } from 'zod';
import { LocatorDescriptor } from './locator.ts';

/** Bump when an event or control changes shape in a way old readers cannot ignore. */
export const PROTOCOL_VERSION = 1;

/** A rectangle in viewport coordinates, CSS pixels. */
export const Rect = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export type Rect = z.infer<typeof Rect>;

export const FailureClass = z.enum([
  /** Nothing matches the selector. */
  'not-found',
  /** More than one element matches. */
  'ambiguous',
  /** Found, but another element sits on top of it. */
  'covered',
  /** Found, but not visible. */
  'hidden',
  /** Found and visible, but disabled or not editable. */
  'disabled',
  /** The action ran, but the step's post-condition did not hold. */
  'postcondition',
  /** The action itself threw for a reason the probe could not classify. */
  'action-error',
  /** Extraction read the page but the data did not validate. */
  'invalid-data',
]);
export type FailureClass = z.infer<typeof FailureClass>;

export const ActionKind = z.enum(['goto', 'click', 'fill', 'select', 'check', 'uncheck', 'press', 'hover', 'extract', 'wait']);
export type ActionKind = z.infer<typeof ActionKind>;

export const StepStatus = z.enum(['passed', 'healed', 'failed', 'skipped', 'human']);
export type StepStatus = z.infer<typeof StepStatus>;

export const RunState = z.enum(['idle', 'running', 'paused', 'awaiting-human', 'human-control', 'finished', 'failed', 'aborted']);
export type RunState = z.infer<typeof RunState>;

/** Visual state of a rectangle the debugger draws over the live view. */
export const TargetState = z.enum(['targeting', 'acting', 'failed', 'healing', 'healed', 'blocker', 'dismissed', 'gated', 'done']);
export type TargetState = z.infer<typeof TargetState>;

/** How the element a step acted on was found. */
export const ResolvedBy = z.enum(['authored', 'cache', 'heal', 'human', 'none']);
export type ResolvedBy = z.infer<typeof ResolvedBy>;

/** Token usage as billed. Every category the provider reports is kept separately. */
export const Usage = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  /** Reasoning tokens. Billed at the output price. */
  thoughtTokens: z.number(),
  cachedTokens: z.number(),
  toolTokens: z.number(),
  totalTokens: z.number(),
});
export type Usage = z.infer<typeof Usage>;
export const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, toolTokens: 0, totalTokens: 0 };

export const Check = z.object({ name: z.string(), ok: z.boolean(), detail: z.string().optional() });
export type Check = z.infer<typeof Check>;

export const HealOutcome = z.enum([
  /** A new locator was found, validated and used. */
  'healed',
  /** Only a blocker was dismissed; the existing selector worked afterwards. */
  'unblocked',
  /** The model said the target is not on the page. */
  'target-absent',
  /** The model could not decide, or its confidence was below the threshold. */
  'unsure',
  /** The model answered, but its answer did not survive validation. */
  'invalid',
  /** A spend or heal-count limit stopped the heal before a model call. */
  'budget',
  /** The provider call failed. */
  'error',
]);
export type HealOutcome = z.infer<typeof HealOutcome>;

export const HealStage = z.enum(['capture', 'model', 'dismiss', 'reveal', 'retry', 'locate', 'validate', 'cache']);
export type HealStage = z.infer<typeof HealStage>;

export const GateReason = z.enum(['author', 'name-pattern', 'payment-form', 'captcha']);
export type GateReason = z.infer<typeof GateReason>;

export const ZodIssueSummary = z.object({ path: z.string(), message: z.string() });
export type ZodIssueSummary = z.infer<typeof ZodIssueSummary>;

const base = { v: z.literal(PROTOCOL_VERSION), seq: z.number().int(), ts: z.number(), runId: z.string() };

export const RunStartedEvent = z.object({
  ...base,
  type: z.literal('run.started'),
  workflow: z.string(),
  script: z.string().nullable(),
  /** Trace directory, absolute. `null` when tracing is off. */
  traceDir: z.string().nullable(),
  cacheFile: z.string().nullable(),
  healing: z.object({
    enabled: z.boolean(),
    /** Why healing is unavailable, when it is. */
    reason: z.string().nullable(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    /** False when the provider cannot report token usage (an agent, a command): cost is then unknown, not zero. */
    costReported: z.boolean().default(true),
  }),
  viewport: z.object({ width: z.number(), height: z.number() }),
  limits: z.object({ maxRunUsd: z.number(), maxHealsPerRun: z.number(), maxAttemptsPerStep: z.number() }),
});

export const StepStartedEvent = z.object({
  ...base,
  type: z.literal('step.started'),
  index: z.number().int(),
  key: z.string(),
  intent: z.string(),
  action: ActionKind,
  /** Authored selector as written, for display. */
  selector: z.string().nullable(),
  /** Value being typed or selected. Always masked for secrets. */
  value: z.string().nullable(),
  secret: z.boolean(),
  url: z.string(),
});

export const StepTargetEvent = z.object({
  ...base,
  type: z.literal('step.target'),
  index: z.number().int(),
  /** `target` is the element being acted on, `expected` is where it used to be, `blocker` is something in the way. */
  kind: z.enum(['target', 'expected', 'blocker']),
  state: TargetState,
  rect: Rect.nullable(),
  label: z.string().nullable(),
});

export const StepFailureEvent = z.object({
  ...base,
  type: z.literal('step.failure'),
  index: z.number().int(),
  failure: FailureClass,
  /** Time from step start until the failure was classified. */
  detectMs: z.number(),
  message: z.string(),
  /** True when a heal will be attempted. */
  willHeal: z.boolean(),
  /** Why no heal follows, when it does not. */
  noHealReason: z.string().nullable(),
});

export const HealStartedEvent = z.object({
  ...base,
  type: z.literal('heal.started'),
  index: z.number().int(),
  healId: z.string(),
  attempt: z.number().int(),
  failure: FailureClass,
});

export const HealStageEvent = z.object({
  ...base,
  type: z.literal('heal.stage'),
  index: z.number().int(),
  healId: z.string(),
  stage: HealStage,
  status: z.enum(['start', 'ok', 'fail']),
  ms: z.number().nullable(),
  detail: z.string().nullable(),
});

export const HealFinishedEvent = z.object({
  ...base,
  type: z.literal('heal.finished'),
  index: z.number().int(),
  healId: z.string(),
  attempt: z.number().int(),
  outcome: HealOutcome,
  failure: FailureClass,
  /** The model's one-sentence reason. */
  reason: z.string(),
  confidence: z.number().nullable(),
  authored: z.string().nullable(),
  locator: LocatorDescriptor.nullable(),
  /** Positional or otherwise fragile locator: shown as a warning. */
  fragile: z.boolean(),
  blockerDismissed: z.boolean(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  usage: Usage,
  costUsd: z.number(),
  /** Model round trip. */
  modelMs: z.number(),
  captureMs: z.number(),
  checks: z.array(Check),
  /** Directory, relative to the trace directory, holding the context sent and the response. */
  artifacts: z.string().nullable(),
});

export const GateEvent = z.object({
  ...base,
  type: z.literal('gate'),
  index: z.number().int(),
  reason: GateReason,
  detail: z.string(),
  /** Exactly what the engine does next if control is handed back, e.g. `click "Submit payment"`. */
  next: z.string(),
  /** False when no debugger is attached, so nobody can answer. */
  attended: z.boolean(),
});

export const StateEvent = z.object({
  ...base,
  type: z.literal('state'),
  state: RunState,
  index: z.number().int().nullable(),
  detail: z.string().nullable(),
});

export const StepFinishedEvent = z.object({
  ...base,
  type: z.literal('step.finished'),
  index: z.number().int(),
  key: z.string(),
  status: StepStatus,
  durationMs: z.number(),
  detectMs: z.number().nullable(),
  /** Failure detected → step completed. Only set when the step recovered. */
  recoveryMs: z.number().nullable(),
  resolvedBy: ResolvedBy,
  /** A cached blocker handler fired during this step. */
  handlerFired: z.boolean(),
  llmCalls: z.number().int(),
  costUsd: z.number(),
  error: z.object({ failure: FailureClass.nullable(), message: z.string() }).nullable(),
});

export const CostEvent = z.object({
  ...base,
  type: z.literal('cost'),
  runCostUsd: z.number(),
  heals: z.number().int(),
  llmCalls: z.number().int(),
  usage: Usage,
});

export const OutputEvent = z.object({
  ...base,
  type: z.literal('output'),
  index: z.number().int(),
  ok: z.boolean(),
  data: z.unknown(),
  issues: z.array(ZodIssueSummary),
});

export const CacheEvent = z.object({
  ...base,
  type: z.literal('cache'),
  workflow: z.string(),
  file: z.string(),
  key: z.string(),
  change: z.enum(['healed', 'handler-added', 'stale-dropped', 'fingerprint']),
  locator: LocatorDescriptor.nullable(),
});

export const FrameMeta = z.object({
  deviceWidth: z.number(),
  deviceHeight: z.number(),
  offsetTop: z.number(),
  pageScaleFactor: z.number(),
  scrollOffsetX: z.number(),
  scrollOffsetY: z.number(),
});
export type FrameMeta = z.infer<typeof FrameMeta>;

/** In a trace, a frame is an event that points at a JPEG file. Live, the JPEG travels as a binary message. */
export const FrameEvent = z.object({
  ...base,
  type: z.literal('frame'),
  frame: z.number().int(),
  file: z.string().nullable(),
  meta: FrameMeta,
});

export const LogEvent = z.object({
  ...base,
  type: z.literal('log'),
  level: z.enum(['info', 'warn', 'error']),
  message: z.string(),
  index: z.number().int().nullable(),
});

export const RunFinishedEvent = z.object({
  ...base,
  type: z.literal('run.finished'),
  status: z.enum(['passed', 'failed', 'aborted']),
  durationMs: z.number(),
  steps: z.object({
    total: z.number().int(),
    passed: z.number().int(),
    healed: z.number().int(),
    failed: z.number().int(),
    skipped: z.number().int(),
    human: z.number().int(),
  }),
  heals: z.number().int(),
  llmCalls: z.number().int(),
  costUsd: z.number(),
  usage: Usage,
  /** Sum of recovery time over healed steps. */
  healMs: z.number(),
  /** Number of cache entries written by this run. */
  cacheWrites: z.number().int(),
  summary: z.string(),
  error: z.string().nullable(),
});

export const EngineEvent = z.discriminatedUnion('type', [
  RunStartedEvent,
  StepStartedEvent,
  StepTargetEvent,
  StepFailureEvent,
  HealStartedEvent,
  HealStageEvent,
  HealFinishedEvent,
  GateEvent,
  StateEvent,
  StepFinishedEvent,
  CostEvent,
  OutputEvent,
  CacheEvent,
  FrameEvent,
  LogEvent,
  RunFinishedEvent,
]);
export type EngineEvent = z.infer<typeof EngineEvent>;
export type EngineEventType = EngineEvent['type'];
export type EventOf<T extends EngineEventType> = Extract<EngineEvent, { type: T }>;

/** An event before the bus stamps it with version, sequence number, time and run id. */
export type EventInput = { [T in EngineEventType]: Omit<EventOf<T>, 'v' | 'seq' | 'ts' | 'runId'> }[EngineEventType];

/**
 * The summary line shown at the end of a run. Every value comes from the run's own
 * events; nothing is rounded up or filled in.
 */
export function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function summaryLine(run: { heals: number; healMs: number; costUsd: number; cacheWrites: number; status: string; durationMs: number; costReported?: boolean }): string {
  if (run.heals === 0) {
    return `${run.status === 'passed' ? 'Passed' : run.status === 'aborted' ? 'Aborted' : 'Failed'} in ${formatDuration(run.durationMs)} · No heals · Cost: ${formatUsd(run.costUsd)}`;
  }
  // A provider that reports no token usage leaves the cost unknown. Unknown is not shown as zero.
  const cost = run.costReported === false ? 'Cost: not reported' : `Cost: ${formatUsd(run.costUsd)}`;
  const cached = run.cacheWrites > 0 ? 'Cached for next run' : 'Nothing cached';
  const lead = run.status === 'passed' ? `Healed in ${formatDuration(run.healMs)}` : `Failed after ${run.heals} heal attempt${run.heals === 1 ? '' : 's'} (${formatDuration(run.healMs)})`;
  return `${lead} · ${cost} · ${cached}`;
}
