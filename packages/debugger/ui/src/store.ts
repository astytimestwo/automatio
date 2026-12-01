import type { ActionKind, Check, EngineEvent, FailureClass, FrameMeta, GateReason, HealOutcome, HealStage, LocatorDescriptor, Rect, ResolvedBy, RunState, Scoreboard, SessionInfo, StepStatus, TargetState, TraceSummary, Usage, ZodIssueSummary } from '@selfheal/protocol';

/**
 * The UI's picture of a run is a pure fold over engine events. Live mode feeds it
 * events as they arrive; replay feeds it the first N events of a saved trace. There
 * is no other source of state, so a replayed run looks exactly like the live one.
 */
export interface HealView {
  healId: string;
  attempt: number;
  failure: FailureClass;
  outcome: HealOutcome | null;
  stages: Array<{ stage: HealStage; status: 'start' | 'ok' | 'fail'; ms: number | null; detail: string | null }>;
  reason: string;
  confidence: number | null;
  authored: string | null;
  locator: LocatorDescriptor | null;
  fragile: boolean;
  blockerDismissed: boolean;
  provider: string | null;
  model: string | null;
  usage: Usage | null;
  costUsd: number;
  modelMs: number;
  captureMs: number;
  checks: Check[];
  artifacts: string | null;
}

export type StepDisplay = StepStatus | 'running' | 'healing' | 'gated';

export interface StepView {
  index: number;
  key: string;
  intent: string;
  action: ActionKind;
  selector: string | null;
  value: string | null;
  secret: boolean;
  status: StepDisplay;
  startedTs: number;
  durationMs: number | null;
  failure: { failure: FailureClass; message: string; detectMs: number; willHeal: boolean; noHealReason: string | null } | null;
  detectMs: number | null;
  recoveryMs: number | null;
  resolvedBy: ResolvedBy | null;
  handlerFired: boolean;
  llmCalls: number;
  costUsd: number;
  error: string | null;
  heals: HealView[];
  gate: { reason: GateReason; detail: string; next: string; attended: boolean } | null;
  wasGated: boolean;
}

export interface OverlayBox {
  index: number;
  kind: 'target' | 'expected' | 'blocker';
  state: TargetState;
  rect: Rect | null;
  label: string | null;
  seq: number;
}

export interface CacheChange {
  key: string;
  change: 'healed' | 'handler-added' | 'stale-dropped' | 'fingerprint';
  locator: LocatorDescriptor | null;
  ts: number;
  file: string;
}

export interface RunView {
  runId: string | null;
  workflow: string;
  state: RunState;
  stateDetail: string | null;
  stateIndex: number | null;
  healing: { enabled: boolean; reason: string | null; provider: string | null; model: string | null; costReported?: boolean } | null;
  viewport: { width: number; height: number };
  steps: StepView[];
  target: OverlayBox | null;
  blocker: OverlayBox | null;
  cost: { usd: number; heals: number; llmCalls: number; inputTokens: number; outputTokens: number };
  output: { index: number; ok: boolean; data: unknown; issues: ZodIssueSummary[] } | null;
  cacheChanges: CacheChange[];
  startedAt: number | null;
  lastTs: number;
  finished: { status: 'passed' | 'failed' | 'aborted'; summary: string; durationMs: number; error: string | null; healMs: number; cacheWrites: number } | null;
  traceDir: string | null;
  cacheFile: string | null;
  /** Address of the automated page when the latest step started. */
  url: string | null;
  logs: Array<{ level: 'info' | 'warn' | 'error'; message: string; ts: number; index: number | null }>;
}

export function emptyRun(): RunView {
  return {
    runId: null,
    workflow: '',
    state: 'idle',
    stateDetail: null,
    stateIndex: null,
    healing: null,
    viewport: { width: 1280, height: 720 },
    steps: [],
    target: null,
    blocker: null,
    cost: { usd: 0, heals: 0, llmCalls: 0, inputTokens: 0, outputTokens: 0 },
    output: null,
    cacheChanges: [],
    startedAt: null,
    lastTs: 0,
    url: null,
    finished: null,
    traceDir: null,
    cacheFile: null,
    logs: [],
  };
}

function healOf(step: StepView, healId: string): HealView | undefined {
  return step.heals.find((heal) => heal.healId === healId);
}

/** Applies one event. Mutates and returns `run`; callers fold over a fresh copy. */
export function applyEvent(run: RunView, event: EngineEvent): RunView {
  if (event.type !== 'frame') run.lastTs = event.ts;
  switch (event.type) {
    case 'run.started': {
      const fresh = emptyRun();
      Object.assign(run, fresh, { runId: event.runId, workflow: event.workflow, healing: event.healing, viewport: event.viewport.width > 0 ? event.viewport : fresh.viewport, startedAt: event.ts, lastTs: event.ts, traceDir: event.traceDir, cacheFile: event.cacheFile, state: 'running' });
      break;
    }
    case 'step.started':
      if (event.url && event.url !== 'about:blank') run.url = event.url;
      run.steps[event.index] = {
        index: event.index,
        key: event.key,
        intent: event.intent,
        action: event.action,
        selector: event.selector,
        value: event.value,
        secret: event.secret,
        status: 'running',
        startedTs: event.ts,
        durationMs: null,
        failure: null,
        detectMs: null,
        recoveryMs: null,
        resolvedBy: null,
        handlerFired: false,
        llmCalls: 0,
        costUsd: 0,
        error: null,
        heals: [],
        gate: null,
        wasGated: false,
      };
      run.target = null;
      run.blocker = null;
      break;
    case 'step.target': {
      const box: OverlayBox = { index: event.index, kind: event.kind, state: event.state, rect: event.rect, label: event.label, seq: event.seq };
      if (event.kind === 'blocker') run.blocker = box;
      else run.target = box;
      break;
    }
    case 'step.failure': {
      const step = run.steps[event.index];
      if (step) {
        step.failure = { failure: event.failure, message: event.message, detectMs: event.detectMs, willHeal: event.willHeal, noHealReason: event.noHealReason };
        step.detectMs = event.detectMs;
        if (event.willHeal) step.status = 'healing';
      }
      break;
    }
    case 'heal.started': {
      const step = run.steps[event.index];
      if (step) {
        step.status = 'healing';
        step.heals.push({ healId: event.healId, attempt: event.attempt, failure: event.failure, outcome: null, stages: [], reason: '', confidence: null, authored: null, locator: null, fragile: false, blockerDismissed: false, provider: null, model: null, usage: null, costUsd: 0, modelMs: 0, captureMs: 0, checks: [], artifacts: null });
      }
      break;
    }
    case 'heal.stage': {
      const heal = run.steps[event.index] ? healOf(run.steps[event.index]!, event.healId) : undefined;
      if (heal) {
        const open = heal.stages.find((stage) => stage.stage === event.stage && stage.status === 'start');
        if (open && event.status !== 'start') Object.assign(open, { status: event.status, ms: event.ms, detail: event.detail ?? open.detail });
        else heal.stages.push({ stage: event.stage, status: event.status, ms: event.ms, detail: event.detail });
      }
      break;
    }
    case 'heal.finished': {
      const heal = run.steps[event.index] ? healOf(run.steps[event.index]!, event.healId) : undefined;
      if (heal) {
        Object.assign(heal, { outcome: event.outcome, failure: event.failure, reason: event.reason, confidence: event.confidence, authored: event.authored, locator: event.locator, fragile: event.fragile, blockerDismissed: event.blockerDismissed, provider: event.provider, model: event.model, usage: event.usage, costUsd: event.costUsd, modelMs: event.modelMs, captureMs: event.captureMs, checks: event.checks, artifacts: event.artifacts });
      }
      break;
    }
    case 'gate': {
      const step = run.steps[event.index];
      if (step) {
        step.gate = { reason: event.reason, detail: event.detail, next: event.next, attended: event.attended };
        step.wasGated = true;
        step.status = 'gated';
      }
      break;
    }
    case 'state': {
      run.state = event.state;
      run.stateDetail = event.detail;
      run.stateIndex = event.index;
      if (event.state === 'running' && event.index !== null) {
        const step = run.steps[event.index];
        if (step && step.status === 'gated') {
          step.status = step.heals.length > 0 && step.heals.some((heal) => heal.outcome === null) ? 'healing' : 'running';
          step.gate = null;
        }
      }
      break;
    }
    case 'step.finished': {
      const step = run.steps[event.index];
      if (step) {
        step.status = event.status;
        step.durationMs = event.durationMs;
        step.detectMs = event.detectMs ?? step.detectMs;
        step.recoveryMs = event.recoveryMs;
        step.resolvedBy = event.resolvedBy;
        step.handlerFired = event.handlerFired;
        step.llmCalls = event.llmCalls;
        step.costUsd = event.costUsd;
        step.error = event.error?.message ?? null;
        step.gate = null;
      }
      run.blocker = null;
      break;
    }
    case 'cost':
      run.cost = { usd: event.runCostUsd, heals: event.heals, llmCalls: event.llmCalls, inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens + event.usage.thoughtTokens };
      break;
    case 'output':
      run.output = { index: event.index, ok: event.ok, data: event.data, issues: event.issues };
      break;
    case 'cache':
      if (event.change !== 'fingerprint') run.cacheChanges.push({ key: event.key, change: event.change, locator: event.locator, ts: event.ts, file: event.file });
      break;
    case 'log':
      run.logs.push({ level: event.level, message: event.message, ts: event.ts, index: event.index });
      break;
    case 'run.finished':
      run.finished = { status: event.status, summary: event.summary, durationMs: event.durationMs, error: event.error, healMs: event.healMs, cacheWrites: event.cacheWrites };
      run.cost = { usd: event.costUsd, heals: event.heals, llmCalls: event.llmCalls, inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens + event.usage.thoughtTokens };
      // A healed target stays marked on the final frame; everything else is cleared.
      if (run.target?.state !== 'healed') run.target = null;
      run.blocker = null;
      break;
    case 'frame':
      break;
  }
  return run;
}

export function foldEvents(events: readonly EngineEvent[], upTo = events.length): RunView {
  const run = emptyRun();
  for (let i = 0; i < upTo && i < events.length; i++) applyEvent(run, events[i]!);
  return run;
}

export type Tab = 'timeline' | 'heal' | 'output' | 'cache';

export interface CacheListing {
  file: string;
  data: {
    workflow: string;
    steps: Record<string, { action: string; intent: string; authored: unknown; scope?: string; heal: null | { locator: LocatorDescriptor; healedAt: string; provider: string; model: string; costUsd: number; reason: string; fragile?: boolean; reveal?: LocatorDescriptor[] }; history: Array<{ at: string; event: string }> }>;
    handlers: Array<{ id: string; trigger: LocatorDescriptor; dismiss: { kind: 'click'; locator: LocatorDescriptor } | { kind: 'escape' }; description: string; learnedAt: string; model: string; costUsd: number }>;
  };
}

export interface ReplayState {
  id: string;
  events: EngineEvent[];
  /** Number of events applied. */
  position: number;
  playing: boolean;
}

export interface AppState {
  token: string;
  connected: boolean;
  session: SessionInfo | null;
  view: 'run' | 'chaos';
  /** Events of the live run. */
  events: EngineEvent[];
  run: RunView;
  replay: ReplayState | null;
  /** Set when the page is a standalone report: there is no server, only the embedded run. */
  report: { id: string; generatedAt: string; frames: { kept: number; total: number } } | null;
  selected: number | null;
  /** True once the user picked a step by hand: selection then stops following the run. */
  pinned: boolean;
  tab: Tab;
  stdio: Array<{ stream: 'stdout' | 'stderr'; line: string }>;
  notice: string | null;
  exit: { code: number | null; signal: string | null } | null;
  scoreboard: Scoreboard | null;
  caches: CacheListing[];
  traces: TraceSummary[];
  frameMeta: FrameMeta | null;
  frameCount: number;
  now: number;
}

type Listener = () => void;

export class Store {
  state: AppState;
  private readonly listeners = new Set<Listener>();
  private scheduled = false;

  constructor(token: string) {
    this.state = { token, connected: false, session: null, view: 'run', events: [], run: emptyRun(), replay: null, report: null, selected: null, pinned: false, tab: 'timeline', stdio: [], notice: null, exit: null, scoreboard: null, caches: [], traces: [], frameMeta: null, frameCount: 0, now: Date.now() };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Changes state and notifies once per animation frame, however many events arrived. */
  update(change: (state: AppState) => void): void {
    change(this.state);
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      for (const listener of this.listeners) listener();
    });
  }

  /** The run being shown: the replayed one in replay mode, the live one otherwise. */
  shown(): RunView {
    return this.state.run;
  }
}

/** The step the inspector should show when the user has not picked one. */
export function autoSelect(run: RunView): number | null {
  if (run.steps.length === 0) return null;
  const active = [...run.steps].reverse().find((step) => step && (step.status === 'healing' || step.status === 'gated' || step.status === 'running'));
  if (active) return active.index;
  const interesting = [...run.steps].reverse().find((step) => step && (step.status === 'healed' || step.status === 'failed' || step.heals.length > 0));
  if (interesting) return interesting.index;
  return run.steps[run.steps.length - 1]?.index ?? null;
}
