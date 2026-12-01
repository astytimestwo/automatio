import { join, resolve as resolvePath } from 'node:path';
import {
  type ActionKind,
  type AuthoredTarget,
  BRAND,
  type Control,
  type EngineEvent,
  type FailureClass,
  type Fingerprint,
  type LocatorDescriptor,
  type Rect,
  type ResolvedBy,
  type RunState,
  type StepStatus,
  type TargetState,
  type Usage,
  describeLocator,
  readEnv,
  slugify,
  stepKey,
  summaryLine,
} from '@selfheal/protocol';
import type { z } from 'zod';
import { EventBus } from './bus.ts';
import { SelectorCache } from './cache.ts';
import { type HealProposal, type ResolvedOptions, type SelfhealOptions, resolveOptions } from './config.ts';
import { CostLedger, UnknownModelPriceError, priceFor } from './cost.ts';
import { DebuggerClient } from './debugger-client.ts';
import { ActionError, type ActionSpec, type CdpSession, type DownloadWatch, type Driver, type ElementQuery } from './driver.ts';
import { AbortError, RunFinishedError, type StepDiagnostics, StepError } from './errors.ts';
import { type Expectation, checkExpectation, describeExpectation, hasConditions } from './expect.ts';
import { type ExtractSpec, Extractor } from './extract.ts';
import { Healer } from './heal.ts';
import type { HealProvider } from './healer/provider.ts';
import { type ElementBrief, type ProbeInfo, type RiskConfigInPage, onElement, onPage } from './inpage.ts';
import { InputDispatcher } from './input.ts';
import { BusyTracker, type ProbeSnapshot, type ProbeState, moreInformative, pollUntil, probeOnce, sleep } from './probe.ts';
import { providerFromEnvironment } from './providers/select.ts';
import { isTestProvider } from './providers/fixture.ts';
import { Redactor } from './redact.ts';
import { lineReporter } from './reporter.ts';
import { decideGate, describeNextAction } from './risk.ts';
import { Screencast } from './screencast.ts';
import { RectMemory, TraceWriter } from './trace.ts';

export interface StepOptions {
  /** What success looks like. Checked after the action; a heal is only trusted when it holds. */
  expect?: Expectation;
  /** `high` always waits for a human. `low` switches the risk heuristics off for this step. */
  risk?: 'high' | 'low';
  /** The value is a secret: it never appears in events, traces, logs, the tree or screenshots. */
  secret?: boolean;
  /** Whole-step time limit. */
  timeoutMs?: number;
  /** `false`: never call the model for this step. */
  heal?: boolean;
  /** A failure skips the step instead of ending the run. */
  optional?: boolean;
}

export interface StepSummary {
  index: number;
  key: string;
  intent: string;
  action: ActionKind;
  status: StepStatus;
  durationMs: number;
  resolvedBy: ResolvedBy;
  llmCalls: number;
  costUsd: number;
  detectMs: number | null;
  recoveryMs: number | null;
  error: string | null;
}

export interface RunResult {
  status: 'passed' | 'failed' | 'aborted';
  workflow: string;
  runId: string;
  durationMs: number;
  steps: StepSummary[];
  heals: number;
  llmCalls: number;
  costUsd: number;
  usage: Usage;
  healMs: number;
  cacheWrites: number;
  /** Validated output of the last `extract` step. */
  output: unknown;
  /** Validated output of every `extract` step, by step key. */
  outputs: Record<string, unknown>;
  traceDir: string | null;
  summary: string;
}

/** One way to find the step's target. */
export interface Candidate {
  source: 'cache' | 'authored' | 'heal';
  target: AuthoredTarget;
  /** Controls to click first when the target is inside a collapsed menu. */
  reveal: LocatorDescriptor[];
}

export type AttemptOutcome =
  | { ok: true; by: 'engine' | 'human' | 'skipped'; info: ProbeInfo | null; candidate: Candidate | null; handlerFired: boolean }
  | { ok: false; failure: FailureClass; message: string; info: ProbeInfo | null; cover: ElementBrief | null; matches: ElementBrief[]; acted: boolean; candidate: Candidate | null; handlerFired: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> };

interface StepRuntime {
  index: number;
  key: string;
  intent: string;
  action: ActionKind;
  authored: AuthoredTarget | null;
  spec: ActionSpec | null;
  options: StepOptions;
  displayValue: string | null;
  secret: boolean;
  startedAt: number;
  deadline: number;
  llmCalls: number;
  costUsd: number;
  handlerFired: boolean;
  /**
   * Set when a human approved the gated action: the element it was approved for.
   * It is used for exactly one attempt and only if the same element is still there.
   */
  approval: { path: string; role: string | null; name: string | null } | null;
  /**
   * The elements this step's action has been dispatched on. An action is never
   * repeated on one of them. A page that reloads after the action gives the same
   * control a new position, so identity is the position or the same tag, role and name.
   */
  actedPaths: Array<{ path: string; tag: string; role: string | null; name: string | null }>;
  /** The look taken while the step was being announced, reused as the first probe. */
  firstLook: { target: AuthoredTarget; snapshot: ProbeSnapshot; at: number } | null;
  tried: Array<{ source: string; selector: string; result: string }>;
  heals: string[];
}

type Signal = 'handback' | 'skip' | 'abort' | 'resume' | 'takeover';

function makeRunId(workflow: string): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${slugify(workflow).slice(0, 40)}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * One run of one workflow. This is the object `selfheal(page, options)` returns.
 *
 * It is the only thing that touches the page on the engine's behalf, and it is an
 * event source: everything it does is announced on the bus.
 */
export class Session {
  readonly workflow: string;
  readonly runId: string;
  readonly options: ResolvedOptions;
  readonly driver: Driver;
  readonly bus: EventBus;
  readonly cache: SelectorCache;
  readonly ledger: CostLedger;
  readonly redactor: Redactor;
  readonly busy = new BusyTracker();
  readonly riskConfig: RiskConfigInPage;
  trace: TraceWriter | null = null;

  private readonly input: SelfhealOptions;
  private readonly startedAt = Date.now();
  private cdp: CdpSession | null = null;
  private screencast: Screencast | null = null;
  private inputDispatcher: InputDispatcher | null = null;
  private debuggerClient: DebuggerClient | null = null;
  private healer: Healer | null = null;
  private healUnavailable: string | null = null;
  private provider: HealProvider | null = null;
  private rects: RectMemory | null = null;
  private extractor: Extractor | null = null;

  private state: RunState = 'idle';
  private finished = false;
  private result: RunResult | null = null;
  private readonly occurrences = new Map<string, number>();
  private readonly summaries: StepSummary[] = [];
  private readonly outputs: Record<string, unknown> = {};
  private lastOutput: unknown = undefined;
  private healMs = 0;

  private pauseRequested = false;
  private takeoverRequested = false;
  private abortRequested = false;
  private waiter: { accept: Set<Signal>; resolve: (signal: Signal) => void } | null = null;
  private navigatedDuringHuman = false;
  private unsubscribeNavigation: (() => void) | null = null;
  /** Set once a secret was typed into a field that shows its text: from then on every frame is checked. */
  private secretArmed = false;
  /** Frames produced before this moment may show a secret. Infinity while one is on screen. */
  private cleanSince = 0;
  private framesHeldNoted = false;
  private secretSheet: { frameUrl: string; styleSheetId: string } | null = null;
  private readonly exitHandler = () => this.finalizeOnExit();

  constructor(driver: Driver, input: SelfhealOptions) {
    this.driver = driver;
    this.input = input;
    this.options = resolveOptions(input);
    this.workflow = this.options.workflow;
    this.runId = makeRunId(this.workflow);
    const apiKey = this.options.apiKey ?? process.env.GEMINI_API_KEY;
    this.redactor = new Redactor([apiKey]);
    this.bus = new EventBus(this.runId, this.redactor);
    this.cache = new SelectorCache({ dir: this.options.cache.dir, workflow: this.workflow, mode: this.options.cache.mode });
    this.ledger = new CostLedger(this.options.budget);
    this.riskConfig = {
      namePatterns: this.options.risk.namePatterns,
      paymentFieldPatterns: this.options.risk.paymentFieldPatterns,
      captchaSelectors: this.options.risk.captchaSelectors,
      captchaFramePatterns: this.options.risk.captchaFramePatterns,
    };
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    const options = this.options;
    if (options.reporter === 'line') this.bus.add(lineReporter());
    const traceRoot = resolvePath(options.trace.dir ?? join(options.cache.dir, 'traces'));
    if (options.trace.enabled) {
      this.trace = new TraceWriter(traceRoot, this.runId, { frameIntervalMs: options.trace.frameIntervalMs, maxFrames: options.trace.maxFrames, keep: options.trace.keep });
      this.bus.add(this.trace);
      this.rects = new RectMemory(traceRoot, slugify(this.workflow));
    }
    if (this.input.onEvent) this.bus.add({ name: 'onEvent', onEvent: this.input.onEvent });

    const debuggerUrl = options.debugger.url ?? readEnv('DEBUGGER_URL');
    if (debuggerUrl) {
      this.debuggerClient = await DebuggerClient.connect(
        debuggerUrl,
        options.debugger.token ?? readEnv('DEBUGGER_TOKEN'),
        (control) => this.handleControl(control),
        () => this.onDebuggerClosed(),
      );
      if (this.debuggerClient) this.bus.add(this.debuggerClient);
    }

    this.cdp = await this.driver.cdp();
    await this.busy.attach(this.cdp);
    this.unsubscribeNavigation = this.driver.onNavigated(() => {
      this.busy.noteNavigation();
      this.navigatedDuringHuman = true;
    });
    this.inputDispatcher = new InputDispatcher(this.cdp);

    const wantFrames = !!this.debuggerClient || (options.trace.enabled && options.trace.maxFrames > 0);
    if (wantFrames) {
      this.screencast = new Screencast(this.cdp, (frame) => this.bus.frame(frame));
      this.screencast.setGate((capturedAtMs) => this.frameAllowed(capturedAtMs));
      await this.screencast.start(options.debugger.screencast);
    }

    // Healing availability. Without it the library is a passthrough: steps behave like plain framework calls.
    if (options.heal === 'off') {
      this.healUnavailable = 'healing is turned off';
    } else if (this.input.provider) {
      this.provider = this.input.provider;
    } else {
      const picked = providerFromEnvironment(options);
      this.provider = picked.provider;
      this.healUnavailable = picked.reason;
    }
    if (this.provider?.costReporting === 'none') {
      this.log('warn', `The provider "${this.provider.name}" does not report token usage: the cost of its heals is not known and the spend cap cannot apply. The limit of ${options.budget.maxHealsPerRun} heals per run still does.`);
    }
    if (this.provider && !isTestProvider(this.provider.name) && this.provider.costReporting !== 'none') {
      try {
        priceFor(this.provider.model, options.prices);
      } catch (error) {
        if (error instanceof UnknownModelPriceError) {
          this.healUnavailable = error.message;
          this.provider = null;
        } else throw error;
      }
    }
    if (this.provider) {
      this.healer = new Healer({
        driver: this.driver,
        cdp: this.cdp,
        bus: this.bus,
        cache: this.cache,
        ledger: this.ledger,
        redactor: this.redactor,
        options,
        provider: this.provider,
        trace: this.trace,
        holdFrames: (on) => this.screencast?.hold(on),
        isAborted: () => this.abortRequested,
        busy: this.busy,
        approveHeal: (proposal) => this.approveHeal(proposal),
      });
    }
    this.extractor = new Extractor(this);

    let viewport = { width: 0, height: 0 };
    try {
      const signals = await this.driver.evaluate(onPage('pageSignals'), { risk: this.riskConfig });
      viewport = { width: signals.viewport.width, height: signals.viewport.height };
    } catch {
      // A page that cannot be evaluated yet (about:blank mid-navigation) reports its size later through frames.
    }
    this.bus.emit({
      type: 'run.started',
      workflow: this.workflow,
      script: process.argv[1] ?? null,
      traceDir: this.trace?.dir ?? null,
      cacheFile: this.options.cache.mode === 'off' ? null : this.cache.file,
      healing: { enabled: !!this.healer, reason: this.healUnavailable, provider: this.provider?.name ?? null, model: this.provider?.model ?? null, costReported: this.provider?.costReporting !== 'none' },
      viewport,
      limits: { maxRunUsd: options.budget.maxRunUsd, maxHealsPerRun: options.budget.maxHealsPerRun, maxAttemptsPerStep: options.budget.maxAttemptsPerStep },
    });
    this.setState('running');
    process.once('exit', this.exitHandler);
  }

  /** Asks the `approveHeal` hook, when there is one, whether a validated heal may be cached. */
  async approveHeal(proposal: Omit<HealProposal, 'workflow'>): Promise<boolean> {
    const hook = this.input.hooks?.approveHeal;
    if (!hook) return true;
    try {
      return (await hook({ workflow: this.workflow, ...proposal })) !== false;
    } catch (error) {
      this.log('warn', `The approveHeal hook threw (${String((error as Error).message).split('\n')[0]}); the heal is not cached.`);
      return false;
    }
  }

  get healingAvailable(): boolean {
    return this.healer !== null;
  }

  get healUnavailableReason(): string | null {
    return this.healUnavailable;
  }

  get healerOrNull(): Healer | null {
    return this.healer;
  }

  get attended(): boolean {
    return this.debuggerClient?.connected === true;
  }

  isAborted(): boolean {
    return this.abortRequested;
  }

  private setState(state: RunState, index: number | null = null, detail: string | null = null): void {
    this.state = state;
    this.bus.emit({ type: 'state', state, index, detail });
  }

  emitTarget(index: number, kind: 'target' | 'expected' | 'blocker', state: TargetState, rect: Rect | null, label: string | null): void {
    this.bus.emit({ type: 'step.target', index, kind, state, rect, label });
  }

  log(level: 'info' | 'warn' | 'error', message: string, index: number | null = null): void {
    this.bus.emit({ type: 'log', level, message, index });
  }

  emitCost(): void {
    this.bus.emit({ type: 'cost', runCostUsd: this.ledger.runCostUsd, heals: this.ledger.heals, llmCalls: this.ledger.llmCalls, usage: this.ledger.usage });
  }

  // ---------------------------------------------------------------- controls

  private handleControl(control: Control): void {
    switch (control.type) {
      case 'pause':
        this.pauseRequested = true;
        break;
      case 'resume':
        this.pauseRequested = false;
        this.deliver('resume');
        break;
      case 'takeover':
        this.takeoverRequested = true;
        this.deliver('takeover');
        break;
      case 'handback':
        this.takeoverRequested = false;
        this.pauseRequested = false;
        this.deliver('handback');
        break;
      case 'skip':
        this.deliver('skip');
        break;
      case 'abort':
        this.abortRequested = true;
        this.deliver('abort');
        break;
      default:
        // Input events. Only one side writes at a time: they are dropped unless a human has control.
        if (this.state === 'awaiting-human' || this.state === 'human-control') this.inputDispatcher?.dispatch(control);
        break;
    }
  }

  private deliver(signal: Signal): void {
    if (this.waiter && this.waiter.accept.has(signal)) {
      const { resolve } = this.waiter;
      this.waiter = null;
      resolve(signal);
    }
  }

  private waitForSignal(accept: Signal[]): Promise<Signal> {
    return new Promise((resolve) => {
      this.waiter = { accept: new Set(accept), resolve };
    });
  }

  private onDebuggerClosed(): void {
    // Nobody can answer any more. A run waiting for a human must not hang.
    if (this.waiter) {
      this.log('warn', 'The debugger disconnected while the run was waiting for a human.');
      this.abortRequested = true;
      this.deliver('abort');
    }
  }

  /** Step boundary: the only place where pause, takeover and abort take effect. */
  private async boundary(): Promise<void> {
    if (this.abortRequested) throw new AbortError();
    if (this.takeoverRequested && this.attended) {
      this.setState('human-control', null, 'Manual takeover');
      const signal = await this.waitForSignal(['handback', 'abort']);
      await this.inputDispatcher?.settled();
      if (signal === 'abort') throw new AbortError();
      this.takeoverRequested = false;
      this.setState('running');
    }
    while (this.pauseRequested && this.attended) {
      this.setState('paused');
      const signal = await this.waitForSignal(['resume', 'takeover', 'handback', 'abort']);
      if (signal === 'abort') throw new AbortError();
      if (signal === 'takeover') {
        this.pauseRequested = false;
        this.setState('human-control', null, 'Manual takeover');
        const next = await this.waitForSignal(['handback', 'abort']);
        await this.inputDispatcher?.settled();
        if (next === 'abort') throw new AbortError();
        this.takeoverRequested = false;
      }
      this.setState('running');
    }
  }

  /**
   * Decides whether a screencast frame may leave the engine (to the debugger and to
   * the trace). A frame is forwarded only if it was produced after a moment at which
   * the page was seen to show no secret in clear text. A cached "clean" result is
   * never reused across a secret fill: arming resets it.
   */
  private async frameAllowed(capturedAtMs: number): Promise<boolean> {
    if (!this.secretArmed) return true;
    const checkStarted = Date.now();
    let dirty = true;
    try {
      const rects = await this.driver.evaluate(onPage('secretRects'), { values: this.redactor.secrets(), selectors: [], passwords: false });
      dirty = rects.length > 0;
    } catch {
      dirty = true;
    }
    if (dirty) {
      this.cleanSince = Number.POSITIVE_INFINITY;
      if (!this.framesHeldNoted) {
        this.framesHeldNoted = true;
        this.log('warn', 'The live view is paused: a secret value is visible in a field that shows its text, and it could not be masked on the page.');
      }
      return false;
    }
    if (this.cleanSince === Number.POSITIVE_INFINITY) this.cleanSince = checkStarted;
    return capturedAtMs > this.cleanSince;
  }

  /**
   * Called before a secret is typed into a field that is not a password field. It
   * makes the field render its text as bullets by adding a style rule through
   * DevTools (an inspector stylesheet: no element or attribute of the page changes).
   * The secret then never appears in the live view, in trace frames or in heal
   * screenshots. If the rule cannot be applied, frames are withheld instead.
   */
  private async maskSecretField(query: ElementQuery): Promise<void> {
    // From here on no frame is forwarded until the page has been seen clean again.
    this.secretArmed = true;
    this.cleanSince = Number.POSITIVE_INFINITY;
    try {
      const cdp = this.cdp!;
      const selector = await query.evaluate(onElement('uniqueCss'), null);
      const url = this.driver.url();
      if (!this.secretSheet || this.secretSheet.frameUrl !== url) {
        await cdp.send('DOM.enable');
        await cdp.send('CSS.enable');
        const tree = await cdp.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
        const sheet = await cdp.send<{ styleSheetId: string }>('CSS.createStyleSheet', { frameId: tree.frameTree.frame.id });
        this.secretSheet = { frameUrl: url, styleSheetId: sheet.styleSheetId };
      }
      await cdp.send('CSS.addRule', { styleSheetId: this.secretSheet.styleSheetId, ruleText: `${selector} { -webkit-text-security: disc !important; }`, location: { startLine: 0, startColumn: 0, endLine: 0, endColumn: 0 } });
      if (!(await query.evaluate(onElement('textIsMasked'), null))) throw new Error('the rule did not take effect');
    } catch (error) {
      this.secretSheet = null;
      this.log('warn', `A secret field could not be masked on the page (${String((error as Error).message).split('\n')[0]}); the live view pauses while it is visible.`);
    }
  }

  // ---------------------------------------------------------------- public step API

  /** Navigates. A failed navigation fails the step; there is nothing to heal. */
  async goto(url: string, options: { intent?: string; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit'; timeoutMs?: number } = {}): Promise<void> {
    const intent = options.intent ?? `Open ${safePath(url)}`;
    const step = await this.begin('goto', intent, null, null, {}, null);
    try {
      await this.driver.goto(url, { timeoutMs: options.timeoutMs ?? this.options.timeouts.navigationMs, waitUntil: options.waitUntil });
      this.finish(step, 'passed', { resolvedBy: 'none' });
    } catch (error) {
      const message = String((error as Error).message ?? error).split('\n')[0] ?? 'navigation failed';
      this.finish(step, 'failed', { resolvedBy: 'none', error: { failure: null, message } });
      throw await this.fail(new StepError(`Navigation to ${url} failed: ${message}`, null, this.diagnostics(step, null), { cause: error }));
    }
  }

  click(intent: string, target: AuthoredTarget, options: StepOptions = {}): Promise<void> {
    return this.act('click', intent, target, { kind: 'click' }, options, null);
  }

  fill(intent: string, target: AuthoredTarget, value: string, options: StepOptions = {}): Promise<void> {
    return this.act('fill', intent, target, { kind: 'fill', value }, options, value);
  }

  select(intent: string, target: AuthoredTarget, value: string, options: StepOptions = {}): Promise<void> {
    return this.act('select', intent, target, { kind: 'select', value }, options, value);
  }

  check(intent: string, target: AuthoredTarget, options: StepOptions = {}): Promise<void> {
    return this.act('check', intent, target, { kind: 'check' }, options, null);
  }

  uncheck(intent: string, target: AuthoredTarget, options: StepOptions = {}): Promise<void> {
    return this.act('uncheck', intent, target, { kind: 'uncheck' }, options, null);
  }

  press(intent: string, target: AuthoredTarget, key: string, options: StepOptions = {}): Promise<void> {
    return this.act('press', intent, target, { kind: 'press', key }, options, key);
  }

  hover(intent: string, target: AuthoredTarget, options: StepOptions = {}): Promise<void> {
    return this.act('hover', intent, target, { kind: 'hover' }, options, null);
  }

  /** Waits until the target is visible. Healable like any other step. */
  waitFor(intent: string, target: AuthoredTarget, options: StepOptions = {}): Promise<void> {
    return this.act('wait', intent, target, null, options, null);
  }

  /**
   * Reads structured data and validates it with a Zod schema. The selectors it relies
   * on go through the same healing path as any other target. Invalid data fails the
   * run and reports the Zod error paths.
   */
  async extract<S extends z.ZodType>(intent: string, schema: S, spec: ExtractSpec, options: StepOptions = {}): Promise<z.infer<S>> {
    const step = await this.begin('extract', intent, 'rows' in spec && spec.rows !== undefined ? spec.rows : null, null, options, null);
    try {
      const result = await this.extractor!.run(step, schema, spec);
      this.outputs[step.key] = result.data;
      this.lastOutput = result.data;
      this.bus.emit({ type: 'output', index: step.index, ok: true, data: result.data, issues: [] });
      this.finish(step, result.healed ? 'healed' : 'passed', { resolvedBy: result.resolvedBy, detectMs: result.detectMs, recoveryMs: result.recoveryMs });
      return result.data as z.infer<S>;
    } catch (error) {
      if (error instanceof AbortError) throw await this.fail(error);
      const failure = error instanceof StepError ? error.failure : null;
      const message = String((error as Error).message ?? error).split('\n')[0] ?? 'extraction failed';
      if (options.optional) {
        this.finish(step, 'skipped', { resolvedBy: 'none', error: { failure, message } });
        return undefined as z.infer<S>;
      }
      this.finish(step, 'failed', { resolvedBy: 'none', error: { failure, message } });
      throw await this.fail(error);
    }
  }

  /** Ends the run: writes the cache and the trace, reports the summary. */
  async done(): Promise<RunResult> {
    if (this.result) return this.result;
    return this.finalize('passed', null);
  }

  // ---------------------------------------------------------------- step machinery

  async begin(action: ActionKind, intent: string, authored: AuthoredTarget | null, spec: ActionSpec | null, options: StepOptions, value: string | null): Promise<StepRuntime> {
    if (this.finished) throw new RunFinishedError();
    try {
      await this.boundary();
    } catch (error) {
      throw await this.fail(error);
    }
    const slugKey = slugify(intent);
    const occurrence = (this.occurrences.get(slugKey) ?? 0) + 1;
    this.occurrences.set(slugKey, occurrence);
    const key = stepKey(intent, occurrence);
    const index = this.summaries.length;

    let secret = options.secret === true;
    let displayValue: string | null = null;
    let firstLook: StepRuntime['firstLook'] = null;
    if (value !== null) {
      if (secret) {
        this.redactor.add(value);
        displayValue = this.redactor.mask();
      } else if (action === 'fill') {
        // Show the value only when the field is known not to be a password field.
        // The look that answers this is kept and reused as the step's first probe.
        if (authored) {
          const cached = this.cache.resolution(key, authored).cached;
          const target: AuthoredTarget = cached ? cached.locator : authored;
          try {
            firstLook = { target, snapshot: await probeOnce(this.driver.query(target), 'fill', this.riskConfig), at: Date.now() };
          } catch {
            firstLook = null;
          }
        }
        // The value is shown only when this look found the element that will be acted
        // on: no cached heal that could redirect the step, exactly one actionable match.
        const settled = firstLook !== null && firstLook.snapshot.state === 'ok' && firstLook.snapshot.info !== null && this.cache.resolution(key, authored).cached === null;
        const known = firstLook?.snapshot.info?.inputType === 'password' ? 'password' : settled ? (firstLook!.snapshot.info!.inputType ?? 'other') : null;
        if (known === 'password') {
          secret = true;
          this.redactor.add(value);
          displayValue = this.redactor.mask();
        } else displayValue = known === null ? this.redactor.mask() : clip(value, 80);
      } else displayValue = clip(value, 80);
    }

    const startedAt = Date.now();
    const step: StepRuntime = {
      index,
      key,
      intent,
      action,
      authored,
      spec,
      options,
      displayValue,
      secret,
      startedAt,
      deadline: startedAt + (options.timeoutMs ?? this.options.timeouts.stepMs),
      llmCalls: 0,
      costUsd: 0,
      handlerFired: false,
      approval: null,
      actedPaths: [],
      firstLook,
      tried: [],
      heals: [],
    };
    this.summaries.push({ index, key, intent, action, status: 'failed', durationMs: 0, resolvedBy: 'none', llmCalls: 0, costUsd: 0, detectMs: null, recoveryMs: null, error: null });
    this.bus.emit({ type: 'step.started', index, key, intent, action, selector: authored === null ? null : describeLocator(authored), value: displayValue, secret, url: this.safeUrl() });
    return step;
  }

  finish(
    step: StepRuntime,
    status: StepStatus,
    extra: { resolvedBy: ResolvedBy; detectMs?: number | null; recoveryMs?: number | null; error?: { failure: FailureClass | null; message: string } | null },
  ): void {
    const durationMs = Date.now() - step.startedAt;
    const summary = this.summaries[step.index];
    if (summary) {
      summary.status = status;
      summary.durationMs = durationMs;
      summary.resolvedBy = extra.resolvedBy;
      summary.llmCalls = step.llmCalls;
      summary.costUsd = step.costUsd;
      summary.detectMs = extra.detectMs ?? null;
      summary.recoveryMs = extra.recoveryMs ?? null;
      summary.error = extra.error?.message ?? null;
    }
    if (status === 'healed' && extra.recoveryMs) this.healMs += extra.recoveryMs;
    this.bus.emit({
      type: 'step.finished',
      index: step.index,
      key: step.key,
      status,
      durationMs,
      detectMs: extra.detectMs ?? null,
      recoveryMs: extra.recoveryMs ?? null,
      resolvedBy: extra.resolvedBy,
      handlerFired: step.handlerFired,
      llmCalls: step.llmCalls,
      costUsd: step.costUsd,
      error: extra.error ?? null,
    });
  }

  diagnostics(step: StepRuntime, noHealReason: string | null): StepDiagnostics {
    return { workflow: this.workflow, stepKey: step.key, intent: step.intent, action: step.action, url: this.safeUrl(), tried: step.tried, heals: step.heals, noHealReason, traceDir: this.trace?.dir ?? null };
  }

  safeUrl(): string {
    try {
      return this.redactor.scrub(this.driver.url());
    } catch {
      return '';
    }
  }

  private seed(step: StepRuntime) {
    return { action: step.action, intent: step.intent, authored: step.authored };
  }

  private async act(action: ActionKind, intent: string, target: AuthoredTarget, spec: ActionSpec | null, options: StepOptions, value: string | null): Promise<void> {
    const step = await this.begin(action, intent, target, spec, options, value);
    try {
      await this.perform(step);
    } catch (error) {
      if (error instanceof AbortError) {
        this.finish(step, 'failed', { resolvedBy: 'none', error: { failure: null, message: 'aborted' } });
        throw await this.fail(error);
      }
      const failure = error instanceof StepError ? error.failure : null;
      const message = error instanceof StepError ? (error.message.split('\n')[0] ?? '') : String((error as Error).message ?? error);
      if (options.optional) {
        this.finish(step, 'skipped', { resolvedBy: 'none', error: { failure, message } });
        return;
      }
      this.finish(step, 'failed', { resolvedBy: 'none', error: { failure, message } });
      throw await this.fail(error);
    }
  }

  private async perform(step: StepRuntime): Promise<void> {
    const cached = this.cache.resolution(step.key, step.authored).cached;
    const candidates: Candidate[] = [];
    if (cached) candidates.push({ source: 'cache', target: cached.locator, reveal: cached.reveal ?? [] });
    if (step.authored !== null) candidates.push({ source: 'authored', target: step.authored, reveal: [] });

    const first = await this.attempt(step, candidates, { quietMs: this.options.timeouts.detectMs, maxMs: this.options.timeouts.detectMaxMs });
    if (first.ok) {
      this.settleSuccess(step, first, cached !== null);
      return;
    }

    // ---- failure detected
    const detectMs = Date.now() - step.startedAt;
    for (const candidate of candidates) {
      step.tried.push({ source: candidate.source === 'cache' ? 'cached heal' : 'authored', selector: describeLocator(candidate.target), result: candidate === first.candidate || candidates.length === 1 ? `${first.failure} (${first.message})` : 'did not resolve' });
    }
    const expectedRect = first.info?.rect ?? this.rects?.get(step.key) ?? null;
    this.emitTarget(step.index, first.info ? 'target' : 'expected', 'failed', expectedRect, step.intent);
    if (first.cover) this.emitTarget(step.index, 'blocker', 'blocker', first.cover.rect, first.cover.name ?? first.cover.text ?? first.cover.tag);

    // A CAPTCHA is never sent to the model and never bypassed: it goes to a human.
    if (await this.captchaPresent()) {
      const gate = await this.gate(step, { reason: 'captcha', detail: 'A CAPTCHA is on the page. It is never solved automatically.' }, `solve the CAPTCHA, then ${describeNextAction(step.action, null, step.intent, step.displayValue)}`, null);
      if (gate === 'skip') {
        this.finish(step, 'skipped', { resolvedBy: 'human', detectMs });
        return;
      }
      const after = await this.attempt(step, candidates, { quietMs: this.options.timeouts.detectMs, maxMs: this.options.timeouts.detectMaxMs });
      if (after.ok) {
        this.settleSuccess(step, after, cached !== null);
        return;
      }
      this.bus.emit({ type: 'step.failure', index: step.index, failure: after.failure, detectMs, message: after.message, willHeal: false, noHealReason: 'the step still fails after the CAPTCHA gate' });
      throw new StepError(`Step failed after the CAPTCHA gate: ${after.failure} (${after.message})`, after.failure, this.diagnostics(step, null));
    }

    let noHealReason: string | null = null;
    if (!this.healer) noHealReason = this.healUnavailable ?? 'healing is unavailable';
    else if (step.options.heal === false) noHealReason = 'healing is turned off for this step';
    else noHealReason = this.ledger.admitHeal();

    this.bus.emit({ type: 'step.failure', index: step.index, failure: first.failure, detectMs, message: first.message, willHeal: noHealReason === null, noHealReason });
    if (noHealReason === null) this.emitCost();

    if (noHealReason === null && this.healer) {
      this.emitTarget(step.index, first.info ? 'target' : 'expected', 'healing', expectedRect, step.intent);
      const healed = await this.healer.healStep({
        index: step.index,
        key: step.key,
        intent: step.intent,
        action: step.action,
        authored: step.authored,
        failedSelector: describeLocator((first.candidate ?? candidates[candidates.length - 1])!.target),
        failure: first.failure,
        failureDetail: first.message,
        cover: first.cover,
        matches: first.matches,
        fingerprint: this.cache.get(step.key)?.fingerprint ?? null,
        expectedRect,
        expectation: step.options.expect ? describeExpectation(step.options.expect) : [],
        expectUrl: step.options.expect?.url ?? null,
        retryExisting: () => {
          this.extendDeadline(step);
          return this.attempt(step, candidates, { quietMs: 600, maxMs: 2500 });
        },
        existingMatches: () => this.anyMatches(candidates),
        tryLocator: (locator, reveal) => {
          this.extendDeadline(step);
          return this.attempt(step, [{ source: 'heal', target: locator, reveal }], { quietMs: 800, maxMs: 3000 });
        },
        coverOf: async (locator) => (await probeOnce(this.driver.query(locator), step.action, this.riskConfig).catch(() => null))?.info?.cover ?? null,
        hasActed: () => step.actedPaths.length > 0,
        actedOn: (element) => step.actedPaths.some((acted) => acted.path === element.path || (acted.tag === element.tag && acted.role === element.role && acted.name !== null && acted.name === element.name)),
        seed: this.seed(step),
      });
      step.llmCalls += healed.llmCalls;
      step.costUsd = Math.round((step.costUsd + healed.costUsd) * 1e7) / 1e7;
      step.heals.push(...healed.log);
      this.emitCost();
      if (healed.success) {
        const outcome = healed.success;
        const recoveryMs = Date.now() - step.startedAt - detectMs;
        if (outcome.ok && outcome.info) {
          this.rects?.set(step.key, outcome.info.rect);
          // A heal that only cleared a blocker leaves the selector as it was; still record what the step acted on.
          if (healed.locator === null && outcome.by !== 'skipped') this.cache.recordFingerprint(step.key, this.seed(step), toFingerprint(outcome.info, this.redactor));
          this.emitTarget(step.index, 'target', 'healed', outcome.info.rect, outcome.info.fingerprint.name ?? step.intent);
        }
        const by = outcome.ok ? outcome.by : 'engine';
        if (by === 'skipped') {
          this.finish(step, 'skipped', { resolvedBy: 'human', detectMs });
          return;
        }
        this.finish(step, by === 'human' ? 'human' : 'healed', { resolvedBy: by === 'human' ? 'human' : healed.locator ? 'heal' : (outcome.ok && outcome.candidate?.source === 'cache' ? 'cache' : 'authored'), detectMs, recoveryMs });
        return;
      }
      noHealReason = null;
      // The heal did not work. Fall through to the plain wait below, then fail.
      this.emitTarget(step.index, first.info ? 'target' : 'expected', 'failed', expectedRect, step.intent);
    }

    // Plain-framework semantics for whatever time the step has left: a script that
    // works without this library must not fail with it. The action is only retried
    // when it has not been dispatched yet.
    if (step.actedPaths.length === 0 && first.failure !== 'ambiguous' && step.authored !== null && step.spec !== null) {
      const remaining = step.deadline - Date.now();
      if (remaining > 250 && !this.abortRequested) {
        const last = await this.attempt(step, [{ source: 'authored', target: step.authored, reveal: [] }], { quietMs: remaining, maxMs: remaining });
        if (last.ok) {
          this.settleSuccess(step, last, false);
          return;
        }
      }
    }

    const headline = `Step failed: ${first.failure} (${first.message})`;
    throw new StepError(headline, first.failure, this.diagnostics(step, noHealReason));
  }

  private settleSuccess(step: StepRuntime, outcome: Extract<AttemptOutcome, { ok: true }>, hadCachedHeal: boolean): void {
    if (outcome.by === 'skipped') {
      this.finish(step, 'skipped', { resolvedBy: 'human' });
      return;
    }
    if (outcome.info) {
      this.rects?.set(step.key, outcome.info.rect);
      if (this.cache.recordFingerprint(step.key, this.seed(step), toFingerprint(outcome.info, this.redactor))) {
        this.bus.emit({ type: 'cache', workflow: this.workflow, file: this.cache.file, key: step.key, change: 'fingerprint', locator: null });
      }
      this.emitTarget(step.index, 'target', 'done', outcome.info.rect, outcome.info.fingerprint.name ?? step.intent);
    }
    if (outcome.candidate?.source === 'authored' && hadCachedHeal) {
      // The cached heal stopped working and the authored selector works again.
      const dropped = this.cache.dropStaleHeal(step.key, 'the authored selector works again');
      if (dropped) {
        this.bus.emit({ type: 'cache', workflow: this.workflow, file: this.cache.file, key: step.key, change: 'stale-dropped', locator: dropped });
        this.cache.flush();
      }
    }
    const resolvedBy: ResolvedBy = outcome.by === 'human' ? 'human' : outcome.candidate?.source === 'cache' ? 'cache' : 'authored';
    this.finish(step, outcome.by === 'human' ? 'human' : 'passed', { resolvedBy });
  }

  /**
   * A heal can take longer than the step's own time limit (a slow model, an agent
   * that thinks). The action it leads to still gets its normal time to run and to
   * meet its post-condition.
   */
  private extendDeadline(step: StepRuntime): void {
    step.deadline = Math.max(step.deadline, Date.now() + this.options.timeouts.actionMs + this.options.timeouts.expectMs);
  }

  /** One look, without waiting: does any candidate match at least one element? */
  async anyMatches(candidates: Candidate[]): Promise<boolean> {
    for (const candidate of candidates) {
      try {
        if ((await this.driver.query(candidate.target).count()) > 0) return true;
      } catch {
        // A selector the framework rejects matches nothing.
      }
    }
    return false;
  }

  /** URL of the page whose CAPTCHA a human has already dealt with. The widget usually stays on the page afterwards. */
  private captchaHandledUrl: string | null = null;

  private async captchaPresent(): Promise<boolean> {
    if (this.captchaHandledUrl !== null && this.captchaHandledUrl === this.driver.url()) return false;
    try {
      const signals = await this.driver.evaluate(onPage('pageSignals'), { risk: this.riskConfig });
      return signals.captcha.present;
    } catch {
      return false;
    }
  }

  /**
   * Probe → risk gate → action → post-condition, for a list of candidates in
   * priority order. Used for the fast path and, unchanged, to validate a heal.
   */
  async attempt(step: StepRuntime, candidates: Candidate[], budget: { quietMs: number; maxMs: number }): Promise<AttemptOutcome> {
    const probe = await this.probeAny(step, candidates, budget);
    if (probe.snapshot.state !== 'ok' || !probe.snapshot.info) {
      const snapshot = probe.snapshot;
      return { ok: false, failure: snapshot.state === 'ok' ? 'not-found' : snapshot.state, message: snapshot.message, info: snapshot.info, cover: snapshot.info?.cover ?? null, matches: snapshot.matches, acted: false, candidate: probe.candidate, handlerFired: step.handlerFired, checks: [] };
    }
    const candidate = probe.candidate!;
    const info = probe.snapshot.info;
    const query = this.driver.query(candidate.target);
    const label = info.fingerprint.name ?? info.fingerprint.text ?? step.intent;
    this.emitTarget(step.index, 'target', 'targeting', info.rect, label);

    // A password field is a secret whether or not the author said so.
    if (step.action === 'fill' && info.inputType === 'password' && step.spec?.kind === 'fill') {
      step.secret = true;
      this.redactor.add(step.spec.value);
    }

    let download: DownloadWatch | null = step.options.expect?.download ? this.driver.armDownload() : null;
    try {
      // ---- risk gate
      const approval = step.approval;
      step.approval = null; // one use only
      const approved = approval !== null && approval.path === info.path && approval.role === info.fingerprint.role && approval.name === info.fingerprint.name;
      const captcha = probe.snapshot.captcha && !(this.captchaHandledUrl !== null && this.captchaHandledUrl === this.driver.url());
      // An approval covers the risk gates for that element. It never covers a CAPTCHA.
      if (!approved || captcha) {
        const decision = decideGate({
          authorRisk: step.options.risk,
          heuristics: this.options.risk.heuristics,
          action: step.action,
          nameMatch: info.risk.nameMatch,
          paymentForm: info.risk.paymentForm,
          captchaPresent: captcha,
          targetName: info.fingerprint.name,
        });
        if (decision) {
          const next = describeNextAction(step.action, info.fingerprint.name ?? info.fingerprint.text, step.intent, step.displayValue);
          const answer = await this.gate(step, decision, next, info.rect, download, query);
          if (answer === 'skip') return { ok: true, by: 'skipped', info, candidate, handlerFired: step.handlerFired };
          if (answer === 'human-done') return { ok: true, by: 'human', info, candidate, handlerFired: step.handlerFired };
          // Approved. The page may have changed while the human had control: look again.
          step.approval = { path: info.path, role: info.fingerprint.role, name: info.fingerprint.name };
          download?.dispose();
          download = null;
          const again = await this.attempt(step, candidates, { quietMs: Math.min(budget.quietMs, 1500), maxMs: Math.min(budget.maxMs, 4000) });
          if (!again.ok && this.navigatedDuringHuman && !hasConditions(step.options.expect) && again.failure === 'not-found') {
            // The human navigated away and the target is gone: they did the step themselves.
            this.log('warn', 'The gated target is gone after human control and the step has no post-condition; treating the step as done by the human.', step.index);
            return { ok: true, by: 'human', info, candidate, handlerFired: step.handlerFired };
          }
          return again;
        }
      }

      // ---- action
      if (step.spec !== null) {
        if (step.secret && step.spec.kind === 'fill' && info.inputType !== 'password') await this.maskSecretField(query);
        this.emitTarget(step.index, 'target', 'acting', info.rect, label);
        const actionMs = Math.max(500, Math.min(this.options.timeouts.actionMs, step.deadline - Date.now()));
        try {
          await query.act(step.spec, { timeoutMs: actionMs });
          step.actedPaths.push({ path: info.path, tag: info.fingerprint.tag, role: info.fingerprint.role, name: info.fingerprint.name });
        } catch (error) {
          if (error instanceof ActionError && error.dispatched) {
            // The action reached the page and then waited on a slow navigation. It must not be repeated.
            step.actedPaths.push({ path: info.path, tag: info.fingerprint.tag, role: info.fingerprint.role, name: info.fingerprint.name });
            await this.busy.waitIdle(Math.max(0, step.deadline - Date.now()));
          } else {
            const again = await probeOnce(query, step.action, this.riskConfig).catch(() => null);
            const failure: FailureClass = again && again.state !== 'ok' ? again.state : 'action-error';
            const message = again && again.state !== 'ok' ? again.message : this.redactor.scrub(String((error as Error).message ?? error).split('\n')[0] ?? 'the action failed');
            return { ok: false, failure, message, info: again?.info ?? info, cover: again?.info?.cover ?? null, matches: again?.matches ?? [], acted: false, candidate, handlerFired: step.handlerFired, checks: [] };
          }
        }
      }

      // ---- post-condition
      if (hasConditions(step.options.expect)) {
        const result = await checkExpectation(step.options.expect, {
          driver: this.driver,
          target: query,
          download,
          timeoutMs: this.options.timeouts.expectMs,
          busy: this.busy,
          isAborted: () => this.abortRequested,
          secret: step.secret,
        });
        if (!result.ok) {
          const failed = result.checks.filter((check) => !check.ok).map((check) => check.detail);
          return { ok: false, failure: 'postcondition', message: `expected ${describeExpectation(step.options.expect).join(' and ')}; ${failed.join('; ')}`, info, cover: null, matches: [], acted: step.spec !== null, candidate, handlerFired: step.handlerFired, checks: result.checks };
        }
      }
      return { ok: true, by: 'engine', info, candidate, handlerFired: step.handlerFired };
    } finally {
      download?.dispose();
    }
  }

  /**
   * Polls the candidates in priority order until one is actionable or the budget
   * is spent. Cached blocker handlers fire here, without a model call, when their
   * trigger element is present and the target is not actionable.
   */
  private async probeAny(step: StepRuntime, candidates: Candidate[], budget: { quietMs: number; maxMs: number }): Promise<{ candidate: Candidate | null; snapshot: ProbeSnapshot }> {
    const handlerFires = new Map<string, number>();
    const revealed = new Set<Candidate>();
    const empty: ProbeSnapshot = { state: 'not-found', count: 0, info: null, matches: [], message: 'no element matches', captcha: false };
    const look = async (): Promise<{ done: boolean; value: { candidate: Candidate | null; snapshot: ProbeSnapshot } }> => {
      let best: { candidate: Candidate | null; snapshot: ProbeSnapshot } = { candidate: candidates[candidates.length - 1] ?? null, snapshot: empty };
      let bestState: ProbeState | null = null;
      for (const candidate of candidates) {
        let snapshot: ProbeSnapshot;
        const first = step.firstLook;
        if (first && first.target === candidate.target && Date.now() - first.at < 250 && first.snapshot.state === 'ok') {
          snapshot = first.snapshot;
          step.firstLook = null;
        } else snapshot = await probeOnce(this.driver.query(candidate.target), step.action, this.riskConfig);
        if (snapshot.state !== 'ok' && candidate.reveal.length > 0 && !revealed.has(candidate)) {
          revealed.add(candidate);
          if (await this.reveal(candidate.reveal)) snapshot = await probeOnce(this.driver.query(candidate.target), step.action, this.riskConfig);
        }
        if (snapshot.state === 'ok') {
          // A cached heal is only trusted while it still points at the same kind of element.
          if (candidate.source === 'cache' && snapshot.info && !this.sameElementKind(step, snapshot.info)) {
            snapshot = { ...snapshot, state: 'not-found', message: 'the cached locator now points at a different element' };
          } else return { done: true, value: { candidate, snapshot } };
        }
        if (bestState === null || moreInformative(snapshot.state, bestState)) {
          best = { candidate, snapshot };
          bestState = snapshot.state;
        }
      }
      const cover = bestState === 'covered' ? (best.snapshot.info?.cover ?? null) : null;
      if (cover !== null && (await this.fireHandlers(step, handlerFires, cover))) {
        // Something was dismissed: look again right away instead of sleeping.
        for (const candidate of candidates) {
          const snapshot = await probeOnce(this.driver.query(candidate.target), step.action, this.riskConfig);
          if (snapshot.state === 'ok') return { done: true, value: { candidate, snapshot } };
        }
      }
      // An ambiguous match does not get better by waiting once the page is quiet.
      const settled = bestState === 'ambiguous' && !this.busy.isBusy() && Date.now() - step.startedAt > 400;
      return { done: settled, value: best };
    };
    const result = await pollUntil(look, budget, this.busy, () => this.abortRequested);
    if (this.abortRequested) throw new AbortError();
    return result.value;
  }

  private sameElementKind(step: StepRuntime, info: ProbeInfo): boolean {
    const stored = this.cache.get(step.key)?.fingerprint;
    if (!stored) return true;
    const now = info.fingerprint;
    if (stored.role && now.role && stored.role !== now.role) return false;
    if (stored.name && now.name && normalizeName(stored.name) !== normalizeName(now.name)) {
      // Names drift a little (counters, dates). Different words altogether mean a different element.
      return sharedWords(stored.name, now.name) > 0;
    }
    return true;
  }

  private async reveal(controls: LocatorDescriptor[]): Promise<boolean> {
    let clicked = false;
    for (const control of controls) {
      const query = this.driver.query(control);
      try {
        const snapshot = await probeOnce(query, 'click', this.riskConfig);
        if (snapshot.state !== 'ok') return clicked;
        await query.act({ kind: 'click' }, { timeoutMs: 2000 });
        clicked = true;
        await sleep(80);
      } catch {
        return clicked;
      }
    }
    return clicked;
  }

  /**
   * Fires a cached blocker handler, without a model call, when the step's target is
   * covered and the handler's trigger is the thing covering it. A handler never
   * fires just because its trigger happens to be somewhere on the page.
   */
  private async fireHandlers(step: StepRuntime, fires: Map<string, number>, cover: ElementBrief): Promise<boolean> {
    let fired = false;
    for (const handler of this.cache.handlers()) {
      if ((fires.get(handler.id) ?? 0) >= 2) continue;
      let triggerRect: Rect | null = null;
      try {
        const trigger = this.driver.query(handler.trigger);
        const snapshot = await probeOnce(trigger, 'wait', this.riskConfig, false);
        if (snapshot.count !== 1 || !snapshot.info?.visible) continue;
        const path = snapshot.info.path;
        const related = path === cover.path || cover.path.startsWith(`${path}/`) || path.startsWith(`${cover.path}/`);
        if (!related) continue;
        triggerRect = snapshot.info.rect;
      } catch {
        continue;
      }
      fires.set(handler.id, (fires.get(handler.id) ?? 0) + 1);
      this.emitTarget(step.index, 'blocker', 'blocker', triggerRect, handler.description);
      try {
        if (handler.dismiss.kind === 'escape') await this.driver.pressKey('Escape');
        else await this.driver.query(handler.dismiss.locator).act({ kind: 'click' }, { timeoutMs: 2000 });
        step.handlerFired = true;
        fired = true;
        this.emitTarget(step.index, 'blocker', 'dismissed', triggerRect, handler.description);
        this.log('info', `Blocker handler "${handler.description}" fired (cached, no model call).`, step.index);
        await sleep(60);
      } catch (error) {
        this.log('warn', `Blocker handler "${handler.description}" could not dismiss its blocker: ${String((error as Error).message ?? error).split('\n')[0]}`, step.index);
      }
    }
    return fired;
  }

  /**
   * Stops and waits for a human. Returns what they decided:
   * `proceed` (hand back, engine performs the step), `human-done` (hand back, the
   * post-condition already holds) or `skip`.
   */
  private async gate(
    step: StepRuntime,
    decision: { reason: 'author' | 'name-pattern' | 'payment-form' | 'captcha'; detail: string },
    next: string,
    rect: Rect | null,
    download: DownloadWatch | null = null,
    query: ElementQuery | null = null,
  ): Promise<'proceed' | 'human-done' | 'skip'> {
    const attended = this.attended;
    this.bus.emit({ type: 'gate', index: step.index, reason: decision.reason, detail: decision.detail, next, attended });
    this.emitTarget(step.index, 'target', 'gated', rect, next);
    // A hook may answer in place of a person, except for a CAPTCHA.
    const hook = this.input.hooks?.onGate;
    if (hook && decision.reason !== 'captcha') {
      let answer: 'proceed' | 'skip' | 'fail' | undefined | void;
      try {
        answer = await hook({ workflow: this.workflow, stepKey: step.key, intent: step.intent, action: step.action, reason: decision.reason, detail: decision.detail, next, attended });
      } catch (error) {
        throw new StepError(`The onGate hook threw: ${String((error as Error).message).split('\n')[0]}`, null, this.diagnostics(step, 'the step is gated, not broken'));
      }
      if (answer === 'proceed' || answer === 'skip') {
        this.log('info', `The onGate hook answered "${answer}" for: ${next}`, step.index);
        return answer;
      }
      if (answer === 'fail') throw new StepError(`The onGate hook refused the step. ${decision.detail}`, null, this.diagnostics(step, 'the step is gated, not broken'));
    }
    if (!attended) {
      const mode = decision.reason === 'captcha' ? 'fail' : this.options.risk.unattended;
      if (mode === 'proceed') return 'proceed';
      if (mode === 'skip') return 'skip';
      const hint = decision.reason === 'captcha' ? 'Run it under the debugger so a human can solve it.' : `Run it under the debugger (${BRAND.name} debug <script>) to approve it, or set risk.unattended to "proceed" or "skip" for unattended runs.`;
      throw new StepError(`Step needs a human and no debugger is attached. ${decision.detail} ${hint}`, null, this.diagnostics(step, 'the step is gated, not broken'));
    }
    this.navigatedDuringHuman = false;
    this.setState('awaiting-human', step.index, `Next: ${next}`);
    const signal = await this.waitForSignal(['handback', 'skip', 'abort']);
    await this.inputDispatcher?.settled();
    if (signal === 'abort') {
      this.abortRequested = true;
      throw new AbortError();
    }
    this.setState('running', step.index);
    // The human has seen this page's CAPTCHA; do not stop at every following step on the same page.
    if (decision.reason === 'captcha') this.captchaHandledUrl = this.driver.url();
    if (signal === 'skip') return 'skip';
    // Hand Back: re-read the page. If the human already did the step, its post-condition holds.
    if (decision.reason !== 'captcha' && hasConditions(step.options.expect)) {
      const result = await checkExpectation(step.options.expect, { driver: this.driver, target: query, download, timeoutMs: 700, busy: null, isAborted: () => this.abortRequested, secret: step.secret });
      if (result.ok) return 'human-done';
    }
    return 'proceed';
  }

  // ---------------------------------------------------------------- end of run

  /** Ends the run as failed (or aborted) and returns the error to throw. */
  async fail(error: unknown): Promise<unknown> {
    // The error goes to the author's code and from there to logs: no secret may ride along.
    if (error instanceof Error) {
      error.message = this.redactor.scrub(error.message);
      if (error.stack) error.stack = this.redactor.scrub(error.stack);
      if (error instanceof StepError) Object.assign(error.diagnostics, this.redactor.scrubDeep(error.diagnostics));
    }
    if (!this.finished) {
      const aborted = error instanceof AbortError;
      await this.finalize(aborted ? 'aborted' : 'failed', String((error as Error)?.message ?? error).split('\n')[0] ?? 'failed');
    }
    return error;
  }

  private buildResult(status: 'passed' | 'failed' | 'aborted'): RunResult {
    const durationMs = Date.now() - this.startedAt;
    const healed = this.summaries.filter((summary) => summary.status === 'healed').length;
    const partial = { heals: this.ledger.heals, healMs: this.healMs, costUsd: this.ledger.runCostUsd, cacheWrites: this.cache.writes, status, durationMs };
    return {
      status,
      workflow: this.workflow,
      runId: this.runId,
      durationMs,
      steps: this.summaries,
      heals: this.ledger.heals,
      llmCalls: this.ledger.llmCalls,
      costUsd: this.ledger.runCostUsd,
      usage: this.ledger.usage,
      healMs: this.healMs,
      cacheWrites: this.cache.writes,
      output: this.lastOutput,
      outputs: this.outputs,
      traceDir: this.trace?.dir ?? null,
      summary: summaryLine({ ...partial, heals: Math.max(healed, this.ledger.heals), costReported: this.provider?.costReporting !== 'none' }),
    };
  }

  private emitFinished(result: RunResult, error: string | null): void {
    const count = (status: StepStatus) => this.summaries.filter((summary) => summary.status === status).length;
    this.bus.emit({
      type: 'run.finished',
      status: result.status,
      durationMs: result.durationMs,
      steps: { total: this.summaries.length, passed: count('passed'), healed: count('healed'), failed: count('failed'), skipped: count('skipped'), human: count('human') },
      heals: result.heals,
      llmCalls: result.llmCalls,
      costUsd: result.costUsd,
      usage: result.usage,
      healMs: result.healMs,
      cacheWrites: result.cacheWrites,
      summary: result.summary,
      error,
    });
  }

  private async finalize(status: 'passed' | 'failed' | 'aborted', error: string | null): Promise<RunResult> {
    if (this.result) return this.result;
    this.finished = true;
    process.off('exit', this.exitHandler);
    try {
      this.cache.flush();
    } catch (flushError) {
      this.log('error', `The selector cache could not be written: ${String((flushError as Error).message)}`);
    }
    this.rects?.flush();
    const result = this.buildResult(status);
    this.result = result;
    this.setState(status === 'passed' ? 'finished' : status === 'aborted' ? 'aborted' : 'failed');
    // Let the last frame arrive before the stream closes, so the trace ends on the final page.
    await sleep(this.screencast ? 120 : 0);
    this.emitFinished(result, error);
    await this.screencast?.stop();
    this.unsubscribeNavigation?.();
    this.busy.detach();
    await this.bus.close();
    try {
      await this.cdp?.detach();
    } catch {
      // The page or browser may already be closed.
    }
    return result;
  }

  /** The script ended without calling done(): record the run as failed so the trace is complete. */
  private finalizeOnExit(): void {
    if (this.finished) return;
    this.finished = true;
    try {
      this.cache.flush();
      this.rects?.flush();
      const result = this.buildResult('failed');
      this.emitFinished(result, 'the script ended without calling done()');
      this.trace?.close();
    } catch {
      // Nothing more can be done during exit.
    }
  }
}

export function toFingerprint(info: ProbeInfo, redactor: Redactor): Fingerprint {
  const fp = info.fingerprint;
  return { tag: fp.tag, role: fp.role, name: fp.name === null ? null : redactor.scrub(fp.name), text: fp.text === null ? null : redactor.scrub(fp.text), attrs: fp.attrs, column: fp.column };
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function safePath(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.pathname === '/' ? parsed.host : parsed.pathname;
  } catch {
    return url;
  }
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function sharedWords(a: string, b: string): number {
  const words = (text: string) => new Set(normalizeName(text).split(/[^a-z0-9]+/).filter((word) => word.length > 2));
  const left = words(a);
  let shared = 0;
  for (const word of words(b)) if (left.has(word)) shared += 1;
  return shared;
}

export type { EngineEvent, StepRuntime };
