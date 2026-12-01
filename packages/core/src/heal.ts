import {
  type ActionKind,
  type AuthoredTarget,
  type BlockerHandler,
  type Check,
  type FailureClass,
  type Fingerprint,
  type HealOutcome,
  type HealStage,
  type LocatorDescriptor,
  type Rect,
  type Usage,
  ZERO_USAGE,
  describeLocator,
  slugify,
} from '@selfheal/protocol';
import type { EventBus } from './bus.ts';
import type { SelectorCache } from './cache.ts';
import type { ResolvedOptions } from './config.ts';
import { type CostLedger, costOf, estimateCallUsd, priceFor } from './cost.ts';
import type { CdpSession, Driver } from './driver.ts';
import type { AttemptOutcome } from './engine.ts';
import { type ExtractAnswer, type ExtractFieldSpec, type HealProvider, type HealRequest, type HealResult, type HealScreenshot, type TargetAnswer, checkExtractAnswer, checkTargetAnswer } from './healer/provider.ts';
import { type ElementBrief, type ElementFacts, type MarkSpec, type PageRect, cdpElementFunction, cdpPageExpression, onElement, onElements, onPage } from './inpage.ts';
import { type LocatorCandidate, fieldCandidates, itemCandidates, targetCandidates } from './locators.ts';
import { type BusyTracker, sleep } from './probe.ts';
import { isTestProvider } from './providers/fixture.ts';
import type { Redactor } from './redact.ts';
import { decideGate } from './risk.ts';
import { type PageTree, type TreeNode, buildTree, captureRaw } from './snapshot.ts';
import type { TraceWriter } from './trace.ts';

export interface HealerDeps {
  driver: Driver;
  cdp: CdpSession;
  bus: EventBus;
  cache: SelectorCache;
  ledger: CostLedger;
  redactor: Redactor;
  options: ResolvedOptions;
  provider: HealProvider;
  trace: TraceWriter | null;
  holdFrames: (on: boolean) => void;
  isAborted: () => boolean;
  busy: BusyTracker;
  /** Asks the author's hook whether a validated heal may be written to the cache. */
  approveHeal?: (proposal: { stepKey: string; intent: string; action: string; authored: string | null; locator: LocatorDescriptor; fragile: boolean; reason: string; confidence: number | null; costUsd: number; provider: string; model: string }) => Promise<boolean>;
}

export interface HealJob {
  index: number;
  key: string;
  intent: string;
  action: ActionKind;
  authored: AuthoredTarget | null;
  failedSelector: string | null;
  failure: FailureClass;
  failureDetail: string;
  /** What covers the target, when the probe found the target covered. */
  cover: ElementBrief | null;
  /** The elements the failing selector matches, when it matches several. */
  matches: ElementBrief[];
  fingerprint: Fingerprint | null;
  expectedRect: Rect | null;
  /** The step's post-conditions in words, for feedback to the model. */
  expectation: string[];
  /** The URL the step expects to reach, when it has such a post-condition. */
  expectUrl: string | RegExp | null;
  /** Tries what was already known (cached heal, authored selector) again. Used after a blocker is dismissed. */
  retryExisting(): Promise<AttemptOutcome>;
  /** One look, without waiting: does anything the step already knew match an element right now? */
  existingMatches(): Promise<boolean>;
  /** What covers the element a locator resolves to right now, if anything. One look, no waiting. */
  coverOf(locator: LocatorDescriptor): Promise<ElementBrief | null>;
  /** True once the step's action has been dispatched on some element. It must not be dispatched there again. */
  hasActed(): boolean;
  /** True when the step's action has already been dispatched on this element (same position, or same tag, role and name). */
  actedOn(element: { path: string; tag: string; role: string | null; name: string | null }): boolean;
  /** Tries a new locator through the engine's normal path: probe, risk gate, action, post-condition. */
  tryLocator(locator: LocatorDescriptor, reveal: LocatorDescriptor[]): Promise<AttemptOutcome>;
  seed: { action: ActionKind; intent: string; authored: AuthoredTarget | null };
}

export interface HealStepResult {
  /** The successful attempt, when the step recovered. */
  success: Extract<AttemptOutcome, { ok: true }> | null;
  /** The new locator. Null when dismissing a blocker was enough. */
  locator: LocatorDescriptor | null;
  llmCalls: number;
  costUsd: number;
  /** One line per attempt, for the step's diagnostics. */
  log: string[];
  final: HealOutcome;
}

export interface ExtractHealJob {
  index: number;
  key: string;
  intent: string;
  rowsAuthored: AuthoredTarget;
  failedSelector: string | null;
  failure: FailureClass;
  failureDetail: string;
  fields: Array<ExtractFieldSpec & { existing: AuthoredTarget }>;
  rowsFingerprint: Fingerprint | null;
  /** Reads and validates with the given locators. `null` for a field keeps its existing selector. */
  tryRead(rows: AuthoredTarget, fields: Record<string, AuthoredTarget>): Promise<{ ok: boolean; problem: string; firstRowPaths: Record<string, string | null>; rowCount: number }>;
}

export interface ExtractHealResult {
  ok: boolean;
  rows: LocatorDescriptor | null;
  fields: Record<string, LocatorDescriptor>;
  fragile: boolean;
  llmCalls: number;
  costUsd: number;
  log: string[];
  final: HealOutcome;
  record: { provider: string; model: string; usage: Usage; costUsd: number; confidence: number | null; reason: string } | null;
}

interface Captured {
  tree: PageTree;
  screenshot: HealScreenshot | null;
  url: string;
  title: string;
  captureMs: number;
}

interface CallRecord {
  result: HealResult | null;
  costUsd: number;
  usage: Usage;
  modelMs: number;
  error: string | null;
}

const clipText = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * The heal pipeline. It runs only when a step has failed, and it never acts on its
 * own authority: every action it takes goes through the engine's `attempt`, so a
 * healed target passes the same probe, the same risk gate and the same
 * post-condition as an authored one. The cache is written only after all of that.
 */
export class Healer {
  private readonly deps: HealerDeps;
  private marksDrawn = false;

  constructor(deps: HealerDeps) {
    this.deps = deps;
  }

  private get isTest(): boolean {
    return isTestProvider(this.deps.provider.name);
  }

  /** True when a call cannot be priced: a test adapter, or a provider that reports no usage and has no price entry. */
  private unpriced(usage: Usage): boolean {
    if (this.isTest) return true;
    const provider = this.deps.provider;
    if (provider.costReporting !== 'none') return false;
    return usage.totalTokens === 0 || !(provider.model in this.deps.options.prices);
  }

  private readonly stageStarted = new Map<string, number>();

  /** Announces a heal stage. The duration is measured from the matching `start`. */
  private stage(index: number, healId: string, stage: HealStage, status: 'start' | 'ok' | 'fail', ms: number | null = null, detail: string | null = null): void {
    const key = `${healId}:${stage}`;
    if (status === 'start') this.stageStarted.set(key, performance.now());
    else if (ms === null) {
      const started = this.stageStarted.get(key);
      if (started !== undefined) ms = Math.round(performance.now() - started);
    }
    if (status !== 'start') this.stageStarted.delete(key);
    this.deps.bus.emit({ type: 'heal.stage', index, healId, stage, status, ms, detail });
  }

  // ---------------------------------------------------------------- capture

  /** DOM node id of the element at a DOM index path, or null. */
  private async backendIdOfPath(path: string): Promise<number | null> {
    try {
      const evaluated = await this.deps.cdp.send<{ result: { objectId?: string } }>('Runtime.evaluate', { expression: cdpPageExpression('elementByPath', { path }), returnByValue: false });
      const objectId = evaluated.result.objectId;
      if (!objectId) return null;
      const described = await this.deps.cdp.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId });
      void this.deps.cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
      return described.node.backendNodeId;
    } catch {
      return null;
    }
  }

  private async redactedIds(): Promise<Set<number>> {
    const ids = new Set<number>();
    if (this.deps.options.redact.length === 0) return ids;
    try {
      const paths = await this.deps.driver.evaluate((selectors: string[]) => {
        const out: string[] = [];
        const pathOf = (el: Element): string => {
          const parts: string[] = [];
          let node: Element | null = el;
          while (node && node !== document.documentElement) {
            const parent: Element | null = node.parentElement;
            if (!parent) break;
            parts.push(String(Array.prototype.indexOf.call(parent.children, node)));
            node = parent;
          }
          return parts.reverse().join('/');
        };
        for (const selector of selectors) {
          try {
            for (const el of Array.from(document.querySelectorAll(selector))) out.push(pathOf(el));
          } catch {
            // Invalid selectors match nothing.
          }
        }
        return out;
      }, this.deps.options.redact);
      for (const path of paths) {
        const id = await this.backendIdOfPath(path);
        if (id !== null) ids.add(id);
      }
    } catch {
      // If the list cannot be resolved, the screenshot masks still apply.
    }
    return ids;
  }

  private async capture(mode: 'target' | 'extract', notesByPath: Array<{ path: string; note: string }>): Promise<Captured> {
    const started = performance.now();
    const { cdp, driver, options, redactor } = this.deps;
    const notes = new Map<number, string>();
    for (const item of notesByPath) {
      const id = await this.backendIdOfPath(item.path);
      if (id !== null) notes.set(id, item.note);
    }
    const [raw, redact, signals] = await Promise.all([captureRaw(cdp), this.redactedIds(), driver.evaluate(onPage('pageSignals'), { risk: { namePatterns: [], paymentFieldPatterns: [], captchaSelectors: [], captchaFramePatterns: [] } })]);
    const tree = buildTree(raw, { mode, maxChars: options.context.maxTreeChars, maxRefs: options.context.maxRefs, redact, scrub: (text) => redactor.scrub(text), notes });

    let screenshot: HealScreenshot | null = null;
    if (options.vision !== 'never') {
      const view = tree.viewport;
      const height = Math.min(view.pageHeight, Math.round(view.height * options.context.maxImageViewports));
      const top = Math.max(0, Math.min(Math.round(view.scrollY - (height - view.height) / 2), Math.round(view.pageHeight - height)));
      const width = view.width;
      const scale = Math.min(1, options.context.maxImagePx / Math.max(width, height));
      const marks: MarkSpec[] = [];
      for (const [ref, node] of tree.refs) {
        const rect = node.rect;
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        if (rect.y + rect.height < top || rect.y > top + height) continue;
        marks.push({ ref, x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      }
      const masks = await driver.evaluate(onPage('secretRects'), { values: redactor.secrets(), selectors: options.redact });
      this.deps.holdFrames(true);
      this.marksDrawn = true;
      try {
        await driver.evaluate(onPage('drawMarks'), { marks, masks, scale });
        const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', {
          format: 'jpeg',
          quality: options.context.jpegQuality,
          clip: { x: 0, y: top, width, height, scale },
          captureBeyondViewport: true,
          optimizeForSpeed: true,
        });
        screenshot = { mime: 'image/jpeg', data: Buffer.from(shot.data, 'base64'), width: Math.round(width * scale), height: Math.round(height * scale) };
      } finally {
        // The marks never outlive the capture, and the tree above was read before they existed.
        try {
          await driver.evaluate(onPage('removeMarks'), null);
        } catch {
          // The page may have navigated; the overlay went with it.
        }
        this.marksDrawn = false;
        this.deps.holdFrames(false);
      }
    }
    return { tree, screenshot, url: redactor.scrub(signals.url), title: redactor.scrub(signals.title), captureMs: Math.round(performance.now() - started) };
  }

  // ---------------------------------------------------------------- model call

  private async call(request: HealRequest, captured: Captured, healDir: string | null): Promise<CallRecord> {
    const { provider, ledger, options, redactor, trace } = this.deps;
    const started = performance.now();
    let record: CallRecord;
    try {
      const result = await provider.heal(request, { timeoutMs: options.timeouts.modelMs });
      const costUsd = this.unpriced(result.usage) ? 0 : costOf(result.usage, priceFor(result.model in options.prices ? result.model : provider.model, options.prices));
      record = { result, costUsd, usage: result.usage, modelMs: result.latencyMs, error: null };
    } catch (error) {
      // A failed call may still have been billed; providers attach the usage when they know it.
      const usage = (error as { usage?: Usage }).usage ?? { ...ZERO_USAGE };
      const costUsd = this.unpriced(usage) || usage.totalTokens === 0 ? 0 : costOf(usage, priceFor(provider.model, options.prices));
      record = { result: null, costUsd, usage, modelMs: Math.round((error as { latencyMs?: number }).latencyMs ?? performance.now() - started), error: redactor.scrub(String((error as Error).message ?? error)) };
    }
    if (record.result !== null || record.usage.totalTokens > 0) ledger.record(record.usage, record.costUsd);
    if (trace && healDir) {
      const { screenshot, ...rest } = request;
      trace.writeArtifact(`${healDir}/context.json`, `${JSON.stringify(redactor.scrubDeep({ ...rest, screenshot: screenshot ? { file: 'screenshot.jpg', mime: screenshot.mime, width: screenshot.width, height: screenshot.height, bytes: screenshot.data.length } : null, tree: undefined, treeStats: captured.tree.stats, truncated: captured.tree.truncated }), null, 2)}\n`);
      trace.writeArtifact(`${healDir}/tree.txt`, `${request.tree}\n`);
      if (screenshot) trace.writeArtifact(`${healDir}/screenshot.jpg`, screenshot.data);
      trace.writeArtifact(`${healDir}/response.json`, `${JSON.stringify(redactor.scrubDeep({ raw: record.result?.raw ?? null, answer: record.result?.answer ?? null, error: record.error, usage: record.usage, costUsd: record.costUsd, modelMs: record.modelMs, provider: provider.name, model: record.result?.model ?? provider.model }), null, 2)}\n`);
    }
    return record;
  }

  private estimate(captured: Captured): number {
    if (this.isTest || this.deps.provider.costReporting === 'none') return 0;
    const { provider, options } = this.deps;
    const imageTokens = captured.screenshot ? (provider.imageTokens?.(captured.screenshot.width, captured.screenshot.height) ?? 1100) : 0;
    return estimateCallUsd(captured.tree.text.length, imageTokens, priceFor(provider.model, options.prices));
  }

  // ---------------------------------------------------------------- locating

  private async factsOf(node: TreeNode): Promise<ElementFacts | null> {
    const { cdp, options } = this.deps;
    try {
      const resolved = await cdp.send<{ object: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: node.backendId });
      const objectId = resolved.object.objectId;
      if (!objectId) return null;
      const called = await cdp.send<{ result: { value?: ElementFacts }; exceptionDetails?: unknown }>('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: cdpElementFunction('facts'),
        arguments: [{ value: { testIdAttrs: options.testIdAttributes } }],
        returnByValue: true,
      });
      void cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
      return called.result.value ?? null;
    } catch {
      return null;
    }
  }

  /** Keeps the first candidate that resolves to exactly the pointed element and nothing else. */
  private async chooseLocator(facts: ElementFacts, candidates: LocatorCandidate[]): Promise<LocatorCandidate | null> {
    for (const candidate of candidates.slice(0, 40)) {
      try {
        const query = this.deps.driver.query(candidate.locator);
        if ((await query.count()) !== 1) continue;
        const path = await query.evaluate(onElement('path'), null);
        if (path === facts.path) return candidate;
      } catch {
        // A candidate the framework rejects is simply not used.
      }
    }
    return null;
  }

  private async locate(node: TreeNode, action: ActionKind): Promise<{ facts: ElementFacts; candidate: LocatorCandidate } | null> {
    const facts = await this.factsOf(node);
    if (!facts) return null;
    const candidate = await this.chooseLocator(facts, targetCandidates(facts, action));
    return candidate ? { facts, candidate } : null;
  }

  /** A locator for the element at a DOM path, e.g. the one an existing selector resolved to. */
  private async locatorForPath(path: string, action: ActionKind): Promise<LocatorCandidate | null> {
    const { cdp, options } = this.deps;
    try {
      const evaluated = await cdp.send<{ result: { objectId?: string } }>('Runtime.evaluate', { expression: cdpPageExpression('elementByPath', { path }), returnByValue: false });
      const objectId = evaluated.result.objectId;
      if (!objectId) return null;
      const called = await cdp.send<{ result: { value?: ElementFacts } }>('Runtime.callFunctionOn', { objectId, functionDeclaration: cdpElementFunction('facts'), arguments: [{ value: { testIdAttrs: options.testIdAttributes } }], returnByValue: true });
      void cdp.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
      const facts = called.result.value;
      if (!facts) return null;
      return await this.chooseLocator(facts, targetCandidates(facts, action));
    } catch {
      return null;
    }
  }

  private nodeLabel(node: TreeNode | undefined): string {
    if (!node) return 'element';
    return `${node.role ?? node.tag}${node.name ? ` "${clipText(node.name, 50)}"` : node.text ? ` "${clipText(node.text, 50)}"` : ''}`;
  }

  private viewportRect(node: TreeNode | undefined, tree: PageTree): Rect | null {
    if (!node?.rect) return null;
    return { x: node.rect.x - tree.viewport.scrollX, y: node.rect.y - tree.viewport.scrollY, width: node.rect.width, height: node.rect.height };
  }

  // ---------------------------------------------------------------- blockers

  /**
   * Dismisses a blocker the model pointed at. The model can only choose between
   * "click this numbered element" and "press Escape"; this method adds its own
   * limits on what a dismissal may click.
   */
  private async dismiss(
    job: HealJob,
    healId: string,
    answer: TargetAnswer,
    tree: PageTree,
  ): Promise<{ ok: boolean; fatal?: boolean; problem: string; handler: Omit<BlockerHandler, 'learnedAt' | 'learnedAtStep' | 'provider' | 'model' | 'costUsd'> | null }> {
    const { driver, options } = this.deps;
    const blockerNode = answer.blocker_ref === null ? undefined : tree.refs.get(answer.blocker_ref);
    const dismissNode = answer.dismiss_ref === null ? undefined : tree.refs.get(answer.dismiss_ref);
    const blockerRect = this.viewportRect(blockerNode ?? dismissNode, tree) ?? job.cover?.rect ?? null;
    this.deps.bus.emit({ type: 'step.target', index: job.index, kind: 'blocker', state: 'blocker', rect: blockerRect, label: this.nodeLabel(blockerNode ?? dismissNode) });

    // The trigger is what must be present for the handler to fire on a later run.
    // It is worked out before the dismissal, while the blocker is still on the page.
    let cover: ElementBrief | null = job.cover;
    if (cover === null && answer.target_ref !== null && !(dismissNode && dialogAncestor(dismissNode))) {
      // The selector may be broken as well as blocked. Then the probe never saw a cover,
      // but the element the model points at as the target may have one.
      const targetNode = tree.refs.get(answer.target_ref);
      const target = targetNode ? await this.locate(targetNode, job.action).catch(() => null) : null;
      if (target) cover = await job.coverOf(target.candidate.locator);
    }
    let trigger: LocatorDescriptor | null = null;
    if (blockerNode) {
      const located = await this.locate(blockerNode, 'wait').catch(() => null);
      trigger = located?.candidate.locator ?? null;
    }
    // No blocker named, or no locator for it: fall back to what the probe saw on top
    // of the target. The dismiss control itself is never used as a trigger, because a
    // handler keyed on "a Close button exists" would fire on unrelated dialogs.
    if (trigger === null && cover) trigger = (await this.locatorForPath(cover.path, 'wait'))?.locator ?? null;
    const urlBefore = stripHash(driver.url());

    let dismiss: BlockerHandler['dismiss'];
    if (answer.dismiss_action === 'click') {
      if (!dismissNode) return { ok: false, problem: 'the dismiss control is not in the list', handler: null };
      // A dismissal is a click the script never asked for, so it is tightly limited:
      // the control must sit inside something that really is an overlay (a dialog, or
      // a layer floating above the page), or inside what the probe saw covering the target.
      const dialog = dialogAncestor(dismissNode);
      const coverId = cover ? await this.backendIdOfPath(cover.path) : null;
      const insideCover = coverId !== null && hasAncestorWithId(dismissNode, coverId);
      if (!dialog && !insideCover) {
        return { ok: false, problem: `[${answer.dismiss_ref}] (${this.nodeLabel(dismissNode)}) is neither inside a dialog nor inside what covers the target, so it is not a dismiss control and was not clicked`, handler: null };
      }
      if (blockerNode && !isInside(dismissNode, blockerNode) && !(dialog !== null && isInside(blockerNode, dialog))) {
        return { ok: false, problem: `[${answer.dismiss_ref}] is not inside the blocker [${answer.blocker_ref}]`, handler: null };
      }
      const located = await this.locate(dismissNode, 'click');
      if (!located) return { ok: false, problem: `no unique locator could be built for the dismiss control [${answer.dismiss_ref}]`, handler: null };
      // A dismissal may never click something that would need a human's approval.
      const gate = decideGate({
        authorRisk: undefined,
        heuristics: true,
        action: 'click',
        nameMatch: options.risk.namePatterns.find((source) => new RegExp(source, 'i').test(located.facts.name ?? located.facts.text ?? '')) ?? null,
        paymentForm: false,
        captchaPresent: false,
        targetName: located.facts.name,
      });
      if (gate) return { ok: false, problem: `the dismiss control "${located.facts.name ?? ''}" looks like a risky action; a dismissal may not click it`, handler: null };
      // Nor one whose name says it ends, removes or leaves something.
      if (NOT_A_DISMISSAL.test(located.facts.name ?? located.facts.text ?? '')) {
        return { ok: false, problem: `the dismiss control "${located.facts.name ?? ''}" does more than close something; a dismissal may not click it`, handler: null };
      }
      // Closing something does not take you to another page. A link that does is not a dismiss control.
      if (located.facts.tag === 'a' && located.facts.href && resolveHref(located.facts.href, driver.url()) !== null) {
        return { ok: false, problem: `the dismiss control "${located.facts.name ?? ''}" is a link to another page; a dismissal may not navigate`, handler: null };
      }
      if (located.facts.inputType === 'submit' || (located.facts.tag === 'button' && located.facts.ancestors.some((ancestor) => ancestor.tag === 'form') && !/close|dismiss|cancel|no thanks|not now|later|skip|reject|decline|minimi[sz]e|hide|×|✕/i.test(located.facts.name ?? ''))) {
        // A form's own button may submit it. Only obviously closing labels are accepted there.
        return { ok: false, problem: `the dismiss control "${located.facts.name ?? ''}" may submit a form`, handler: null };
      }
      try {
        await driver.query(located.candidate.locator).act({ kind: 'click' }, { timeoutMs: 2500 });
      } catch (error) {
        return { ok: false, problem: `clicking the dismiss control failed: ${String((error as Error).message).split('\n')[0]}`, handler: null };
      }
      dismiss = { kind: 'click', locator: located.candidate.locator };
    } else {
      try {
        await driver.pressKey('Escape');
      } catch (error) {
        return { ok: false, problem: `pressing Escape failed: ${String((error as Error).message).split('\n')[0]}`, handler: null };
      }
      dismiss = { kind: 'escape' };
    }

    // Wait for the blocker to go away.
    const deadline = Date.now() + 1800;
    let gone = false;
    const watch = trigger ?? (dismiss.kind === 'click' ? dismiss.locator : null);
    while (Date.now() < deadline) {
      if (watch === null) {
        await sleep(250);
        gone = true;
        break;
      }
      try {
        const query = driver.query(watch);
        if ((await query.count()) === 0) {
          gone = true;
          break;
        }
        const briefs = await query.evaluateAll(onElements('briefAll'), { limit: 3 });
        if (briefs.every((brief) => brief.rect.width === 0 || brief.rect.height === 0)) {
          gone = true;
          break;
        }
      } catch {
        gone = true;
        break;
      }
      await sleep(60);
    }
    if (stripHash(driver.url()) !== urlBefore) {
      // The click took the page somewhere else: it was not a dismissal. Nothing more is tried on this step.
      return { ok: false, fatal: true, problem: `clicking ${dismiss.kind === 'click' ? describeLocator(dismiss.locator) : 'Escape'} navigated the page to ${redactUrl(driver.url())}; that was not a dismissal`, handler: null };
    }
    // A trigger that is still present after a click may simply be a container that
    // stays in the DOM (a minimised widget). The retry of the step decides.
    this.deps.bus.emit({ type: 'step.target', index: job.index, kind: 'blocker', state: gone ? 'dismissed' : 'blocker', rect: blockerRect, label: this.nodeLabel(blockerNode ?? dismissNode) });
    this.stage(job.index, healId, 'dismiss', 'ok', null, `${dismiss.kind === 'escape' ? 'pressed Escape' : `clicked ${describeLocator(dismiss.locator)}`}${gone ? '' : ' (the blocker element is still in the page)'}`);
    const description = clipText(this.nodeLabel(blockerNode ?? dismissNode), 80);
    return { ok: true, problem: '', handler: trigger ? { id: slugify(`${description}-${describeLocator(trigger)}`).slice(0, 60), trigger, dismiss, description } : null };
  }

  private rememberHandler(job: { key: string; index: number }, handler: Omit<BlockerHandler, 'learnedAt' | 'learnedAtStep' | 'provider' | 'model' | 'costUsd'>, costUsd: number): void {
    const { cache, provider, bus } = this.deps;
    const added = cache.addHandler({ ...handler, learnedAt: new Date().toISOString(), learnedAtStep: job.key, provider: provider.name, model: provider.model, costUsd });
    if (added) bus.emit({ type: 'cache', workflow: cache.workflow, file: cache.file, key: handler.id, change: 'handler-added', locator: handler.trigger });
  }

  // ---------------------------------------------------------------- one target

  async healStep(job: HealJob): Promise<HealStepResult> {
    const { bus, options, ledger, provider, cache, redactor } = this.deps;
    const log: string[] = [];
    let llmCalls = 0;
    let costUsd = 0;
    let final: HealOutcome = 'error';
    let failure = job.failure;
    let failureDetail = job.failureDetail;
    let cover = job.cover;
    let matches = job.matches;
    let previous: HealRequest['previous'] = null;
    const reveal: LocatorDescriptor[] = [];
    let pendingHandler: Omit<BlockerHandler, 'learnedAt' | 'learnedAtStep' | 'provider' | 'model' | 'costUsd'> | null = null;
    let blockerDismissed = false;

    for (let attempt = 1; attempt <= options.budget.maxAttemptsPerStep; attempt++) {
      if (this.deps.isAborted()) break;
      const healId = `${String(job.index + 1).padStart(2, '0')}-${attempt}`;
      const healDir = `heals/${healId}`;
      bus.emit({ type: 'heal.started', index: job.index, healId, attempt, failure });
      const checks: Check[] = [];
      let usage: Usage = { ...ZERO_USAGE };
      let callCost = 0;
      let modelMs = 0;
      let captureMs = 0;
      let reason = '';
      let confidence: number | null = null;
      let locator: LocatorDescriptor | null = null;
      let fragile = false;
      const finishAttempt = (outcome: HealOutcome, message: string) => {
        final = outcome;
        log.push(`#${attempt} ${outcome}: ${message}`);
        bus.emit({
          type: 'heal.finished',
          index: job.index,
          healId,
          attempt,
          outcome,
          failure,
          reason: reason || message,
          confidence,
          authored: job.failedSelector,
          locator,
          fragile,
          blockerDismissed,
          provider: provider.name,
          model: provider.model,
          usage,
          costUsd: callCost,
          modelMs,
          captureMs,
          checks,
          artifacts: this.deps.trace ? healDir : null,
        });
      };

      /**
       * Writes a validated heal to the cache. Only a heal the engine itself exercised
       * is written: if a human completed the step at a gate, nothing was proven about
       * the locator. The author's approveHeal hook has the last word.
       */
      const commit = async (outcome: Extract<AttemptOutcome, { ok: true }>, healed: LocatorDescriptor, opened: LocatorDescriptor[]): Promise<void> => {
        if (outcome.by !== 'engine') {
          checks.push({ name: 'approved for the cache', ok: false, detail: 'not cached: a human completed the step, so the locator was not exercised' });
          this.stage(job.index, healId, 'cache', 'ok', null, 'not cached: the step was not performed by the engine');
          return;
        }
        const seen = outcome.info?.fingerprint ?? null;
        const fingerprint: Fingerprint | null = seen ? { ...seen, name: seen.name === null ? null : redactor.scrub(seen.name), text: seen.text === null ? null : redactor.scrub(seen.text) } : null;
        const approved = (await this.deps.approveHeal?.({ stepKey: job.key, intent: job.intent, action: job.action, authored: job.failedSelector, locator: healed, fragile, reason, confidence, costUsd, provider: provider.name, model: provider.model })) ?? true;
        checks.push({ name: 'approved for the cache', ok: approved, detail: approved ? undefined : 'the approveHeal hook declined; the heal is used for this run only' });
        if (!approved) {
          this.stage(job.index, healId, 'cache', 'ok', null, 'not cached: the approveHeal hook declined');
          return;
        }
        cache.recordHeal(
          job.key,
          job.seed,
          { locator: healed, healedAt: new Date().toISOString(), provider: provider.name, model: provider.model, costUsd, usage, failure: job.failure, confidence, reason, ...(fragile ? { fragile: true } : {}), ...(opened.length > 0 ? { reveal: opened } : {}) },
          fingerprint,
        );
        if (pendingHandler) this.rememberHandler(job, pendingHandler, 0);
        const wrote = cache.flush();
        bus.emit({ type: 'cache', workflow: cache.workflow, file: cache.file, key: job.key, change: 'healed', locator: healed });
        this.stage(job.index, healId, 'cache', 'ok', null, wrote ? 'cache file updated' : cache.mode === 'readwrite' ? 'no change' : `cache is ${cache.mode}: not written`);
      };

      // ---- capture
      this.stage(job.index, healId, 'capture', 'start');
      let captured: Captured;
      try {
        const notes: Array<{ path: string; note: string }> = [];
        if (cover) notes.push({ path: cover.path, note: 'this is on top of the element the selector matches' });
        for (const match of matches) notes.push({ path: match.path, note: 'the failing selector matches this' });
        captured = await this.capture('target', notes);
      } catch (error) {
        this.stage(job.index, healId, 'capture', 'fail', null, String((error as Error).message));
        finishAttempt('error', `the page could not be captured: ${String((error as Error).message).split('\n')[0]}`);
        break;
      }
      captureMs = captured.captureMs;
      this.stage(job.index, healId, 'capture', 'ok', captureMs, `${captured.tree.stats.refs} elements, ${captured.tree.stats.chars} characters${captured.screenshot ? `, screenshot ${captured.screenshot.width}×${captured.screenshot.height}` : ', no screenshot'}`);

      // ---- budget
      const refused = ledger.admitCall(this.estimate(captured));
      if (refused) {
        checks.push({ name: 'budget', ok: false, detail: refused });
        finishAttempt('budget', refused);
        break;
      }

      // ---- model
      const request: HealRequest = {
        mode: 'target',
        stepKey: job.key,
        attempt,
        intent: job.intent,
        action: job.action,
        authored: job.failedSelector,
        failure,
        failureDetail: redactor.scrub(failureDetail),
        fingerprint: job.fingerprint,
        url: captured.url,
        title: captured.title,
        tree: captured.tree.text,
        refs: Array.from(captured.tree.refs.keys()),
        screenshot: captured.screenshot,
        previous,
        fields: [],
      };
      this.stage(job.index, healId, 'model', 'start', null, `${provider.name} ${provider.model}`);
      const call = await this.call(request, captured, this.deps.trace ? healDir : null);
      llmCalls += 1;
      usage = call.usage;
      callCost = call.costUsd;
      costUsd = Math.round((costUsd + call.costUsd) * 1e7) / 1e7;
      modelMs = call.modelMs;
      if (!call.result) {
        this.stage(job.index, healId, 'model', 'fail', modelMs, call.error);
        checks.push({ name: 'model answered', ok: false, detail: call.error ?? 'no answer' });
        finishAttempt('error', call.error ?? 'the model call failed');
        // A second identical call rarely helps and costs again; only retry when attempts remain and the error was not a refusal to answer.
        previous = null;
        continue;
      }
      this.stage(job.index, healId, 'model', 'ok', modelMs, this.deps.provider.costReporting === 'none' ? 'tokens not reported' : `${usage.inputTokens} in, ${usage.outputTokens + usage.thoughtTokens} out`);
      const answer = call.result.answer as TargetAnswer;
      reason = clipText(redactor.scrub(answer.reason), 300);
      confidence = answer.confidence;

      const problems = checkTargetAnswer(answer, request.refs);
      checks.push({ name: 'answer uses only listed elements', ok: problems.length === 0, detail: problems.map((problem) => `${problem.field}: ${problem.message}`).join('; ') || undefined });
      if (problems.length > 0) {
        previous = { answer, problem: problems.map((problem) => `${problem.field}: ${problem.message}`).join('; ') };
        finishAttempt('invalid', previous.problem);
        continue;
      }
      if (answer.outcome === 'absent') {
        // A legitimate answer. The step fails cleanly; nothing is clicked.
        finishAttempt('target-absent', reason || 'the model found no element that does this job');
        break;
      }
      if (answer.outcome === 'unsure' || answer.confidence < options.minConfidence) {
        checks.push({ name: 'confidence', ok: false, detail: `${answer.confidence.toFixed(2)} (minimum ${options.minConfidence})` });
        finishAttempt('unsure', answer.outcome === 'unsure' ? reason || 'the model could not decide' : `confidence ${answer.confidence.toFixed(2)} is below ${options.minConfidence}`);
        break;
      }

      // ---- blocker
      if (answer.outcome === 'blocked') {
        this.stage(job.index, healId, 'dismiss', 'start');
        const dismissed = await this.dismiss(job, healId, answer, captured.tree);
        checks.push({ name: 'blocker dismissed', ok: dismissed.ok, detail: dismissed.problem || undefined });
        if (!dismissed.ok) {
          this.stage(job.index, healId, 'dismiss', 'fail', null, dismissed.problem);
          previous = { answer, problem: dismissed.problem };
          finishAttempt('invalid', dismissed.problem);
          if (dismissed.fatal) break;
          continue;
        }
        blockerDismissed = true;
        pendingHandler = dismissed.handler;
        // The existing selector is usually still correct: try it before anything new.
        // When the answer also names a target and the existing selector matches
        // nothing at all, there is nothing to retry and no reason to wait for it.
        // And if the step's action has already been dispatched, the existing selector is not tried again at all.
        const alreadyActed = job.hasActed();
        const worthRetrying = !alreadyActed && (answer.target_ref === null || (await job.existingMatches()));
        this.stage(job.index, healId, 'retry', 'start', null, 'the existing selector, now that the blocker is gone');
        const again: AttemptOutcome = worthRetrying
          ? await job.retryExisting()
          : { ok: false, failure: alreadyActed ? 'postcondition' : 'not-found', message: alreadyActed ? 'the action already ran on the existing selector and is not repeated' : 'the existing selector matches nothing', info: null, cover: null, matches: [], acted: false, candidate: null, handlerFired: false, checks: [] };
        if (again.ok) {
          checks.push({ name: 'existing selector works after dismissal', ok: true });
          // A handler is only learned from a dismissal the engine itself went on to benefit from.
          if (pendingHandler && again.by === 'engine') this.rememberHandler(job, pendingHandler, callCost);
          cache.flush();
          this.stage(job.index, healId, 'retry', 'ok', null, 'the existing selector works');
          this.stage(job.index, healId, 'cache', 'ok', null, pendingHandler ? 'blocker handler saved' : 'nothing to save');
          finishAttempt('unblocked', reason || 'the blocker was dismissed');
          return { success: again, locator: null, llmCalls, costUsd, log, final: 'unblocked' };
        }
        // Not a failure of the heal: the selector was broken as well as blocked.
        this.stage(job.index, healId, 'retry', 'ok', null, `the existing selector still fails (${again.failure}); continuing with the element the model pointed at`);
        if (again.acted || answer.target_ref === null) checks.push({ name: 'existing selector works after dismissal', ok: false, detail: `${again.failure}: ${again.message}` });
        failure = again.failure;
        failureDetail = again.message;
        cover = again.cover;
        matches = again.matches;
        if (again.acted) {
          // The action ran and its post-condition failed: do not act again on this attempt.
          previous = { answer, problem: `after dismissing the blocker the action ran, but: ${again.message}` };
          finishAttempt('invalid', previous.problem);
          continue;
        }
        if (answer.target_ref === null) {
          previous = { answer, problem: `the blocker was dismissed, but the step still fails: ${again.failure} (${again.message})` };
          finishAttempt('invalid', previous.problem);
          continue;
        }
        // Fall through: the answer also named a target.
      }

      // ---- hidden behind a menu
      if (answer.outcome === 'hidden') {
        const revealNode = tree(captured).refs.get(answer.reveal_ref!);
        this.stage(job.index, healId, 'reveal', 'start', null, this.nodeLabel(revealNode));
        const allowed = revealNode !== undefined && looksLikeDisclosure(revealNode);
        checks.push({ name: 'reveal control is a menu or disclosure', ok: allowed, detail: allowed ? undefined : `${this.nodeLabel(revealNode)} is not marked as opening a menu` });
        if (!allowed || !revealNode) {
          this.stage(job.index, healId, 'reveal', 'fail');
          previous = { answer, problem: `[${answer.reveal_ref}] is not a menu or disclosure control, so it was not clicked` };
          finishAttempt('invalid', previous.problem);
          continue;
        }
        const located = await this.locate(revealNode, 'click');
        if (!located) {
          this.stage(job.index, healId, 'reveal', 'fail');
          previous = { answer, problem: `no unique locator could be built for [${answer.reveal_ref}]` };
          finishAttempt('invalid', previous.problem);
          continue;
        }
        try {
          await this.deps.driver.query(located.candidate.locator).act({ kind: 'click' }, { timeoutMs: 2500 });
          await sleep(150);
        } catch (error) {
          this.stage(job.index, healId, 'reveal', 'fail');
          previous = { answer, problem: `opening [${answer.reveal_ref}] failed: ${String((error as Error).message).split('\n')[0]}` };
          finishAttempt('invalid', previous.problem);
          continue;
        }
        reveal.push(located.candidate.locator);
        this.stage(job.index, healId, 'reveal', 'ok', null, `opened ${describeLocator(located.candidate.locator)}`);
        // The existing selector may simply have been pointing at the collapsed item: try it before asking again.
        // Not if the step's action has already been dispatched: an action is never repeated.
        const again: AttemptOutcome = job.hasActed()
          ? { ok: false, failure: 'postcondition', message: 'the action already ran on the existing selector and is not repeated', info: null, cover: null, matches: [], acted: false, candidate: null, handlerFired: false, checks: [] }
          : await job.retryExisting();
        if (again.ok) {
          checks.push({ name: 'existing selector works once the menu is open', ok: true });
          if (again.by !== 'skipped' && again.info) {
            const revealedLocator = await this.locatorForPath(again.info.path, job.action);
            if (revealedLocator) {
              locator = revealedLocator.locator;
              fragile = revealedLocator.fragile;
              await commit(again, locator, [...reveal]);
            }
          }
          finishAttempt('healed', reason || 'the target was inside a collapsed menu');
          return { success: again, locator, llmCalls, costUsd, log, final: 'healed' };
        }
        if (again.acted) {
          previous = { answer, problem: `after opening [${answer.reveal_ref}] the action ran, but: ${again.message}` };
          finishAttempt('invalid', previous.problem);
          continue;
        }
        failure = again.failure;
        failureDetail = again.message;
        previous = { answer, problem: `[${answer.reveal_ref}] was opened. The snapshot below shows the page now; point at the target if it is there.` };
        finishAttempt('invalid', 'opened a collapsed menu; looking again');
        continue;
      }

      // ---- target
      const node = captured.tree.refs.get(answer.target_ref!);
      if (!node) {
        previous = { answer, problem: 'no target was given' };
        finishAttempt('invalid', previous.problem);
        continue;
      }
      this.stage(job.index, healId, 'locate', 'start', null, this.nodeLabel(node));
      const located = await this.locate(node, job.action);
      checks.push({ name: 'locator resolves to exactly the pointed element', ok: located !== null, detail: located ? describeLocator(located.candidate.locator) : 'no candidate was unique' });
      if (!located) {
        this.stage(job.index, healId, 'locate', 'fail');
        previous = { answer, problem: `no locator could be built that matches [${answer.target_ref}] and nothing else` };
        finishAttempt('invalid', previous.problem);
        continue;
      }
      locator = located.candidate.locator;
      fragile = located.candidate.fragile;
      this.stage(job.index, healId, 'locate', 'ok', null, describeLocator(locator));
      bus.emit({ type: 'step.target', index: job.index, kind: 'target', state: 'healing', rect: this.viewportRect(node, captured.tree), label: this.nodeLabel(node) });

      // ---- a check that costs nothing and prevents a wrong click: a plain link whose
      // destination contradicts the step's expected URL is not the target. It is only
      // enforced on the first attempt, because a link may legitimately redirect.
      if (job.action === 'click' && job.expectUrl !== null && attempt === 1 && located.facts.tag === 'a' && located.facts.href) {
        const destination = resolveHref(located.facts.href, captured.url);
        const agrees = destination === null || (typeof job.expectUrl === 'string' ? destination.includes(job.expectUrl) : new RegExp(job.expectUrl.source, job.expectUrl.flags.replace('g', '')).test(destination));
        checks.push({ name: 'link destination agrees with the expected URL', ok: agrees, detail: agrees ? undefined : `the link goes to ${destination}` });
        if (!agrees) {
          previous = { answer, problem: `[${answer.target_ref}] (${this.nodeLabel(node)}) is a link to ${destination}, but after this step ${job.expectation.join(' and ')}. It was not clicked. Pick the element that leads there, or answer "absent".` };
          locator = null;
          finishAttempt('invalid', previous.problem);
          continue;
        }
      }

      // ---- the step's action is never dispatched twice on one element
      if (job.actedOn({ path: located.facts.path, tag: located.facts.tag, role: located.facts.role, name: located.facts.name })) {
        checks.push({ name: 'action not repeated on the same element', ok: false, detail: `the action already ran on ${this.nodeLabel(node)}` });
        previous = { answer, problem: `the action has already been performed on [${answer.target_ref}] (${this.nodeLabel(node)}) and the expected result did not happen. It will not be performed there again. Point at a different element, or answer "absent".` };
        locator = null;
        finishAttempt('invalid', previous.problem);
        continue;
      }

      // ---- validate: the engine's normal path, including the risk gate and the post-condition
      this.stage(job.index, healId, 'validate', 'start');
      const outcome = await job.tryLocator(locator, reveal);
      if (outcome.ok) {
        checks.push({ name: 'element is visible and enabled', ok: true });
        checks.push({ name: `element suits "${job.action}"`, ok: true });
        if (outcome.by === 'engine') checks.push({ name: 'action ran', ok: true });
        if (job.expectation.length > 0) checks.push({ name: `post-condition: ${job.expectation.join(' and ')}`, ok: true });
        this.stage(job.index, healId, 'validate', 'ok');
        if (outcome.by !== 'skipped') await commit(outcome, locator, reveal);
        finishAttempt('healed', reason || `now ${describeLocator(locator)}`);
        return { success: outcome, locator, llmCalls, costUsd, log, final: 'healed' };
      }
      const visibleOk = outcome.failure !== 'hidden' && outcome.failure !== 'not-found' && outcome.failure !== 'covered';
      checks.push({ name: 'element is visible and enabled', ok: visibleOk && outcome.failure !== 'disabled', detail: visibleOk ? undefined : outcome.message });
      checks.push({ name: `element suits "${job.action}"`, ok: outcome.failure !== 'disabled', detail: outcome.failure === 'disabled' ? outcome.message : undefined });
      checks.push({ name: 'action ran', ok: outcome.acted, detail: outcome.acted ? undefined : outcome.message });
      if (job.expectation.length > 0) checks.push({ name: `post-condition: ${job.expectation.join(' and ')}`, ok: false, detail: outcome.failure === 'postcondition' ? outcome.message : 'not reached' });
      this.stage(job.index, healId, 'validate', 'fail', null, `${outcome.failure}: ${outcome.message}`);
      previous = {
        answer,
        problem: outcome.acted
          ? `the action was performed on [${answer.target_ref}] (${this.nodeLabel(node)}), but the expected result did not happen: ${outcome.message}. That element is probably not the target.`
          : `[${answer.target_ref}] (${this.nodeLabel(node)}) could not be used: ${outcome.failure} (${outcome.message})`,
      };
      failure = outcome.failure;
      failureDetail = outcome.message;
      cover = outcome.cover;
      matches = [];
      finishAttempt('invalid', previous.problem);
    }
    return { success: null, locator: null, llmCalls, costUsd, log, final };
  }

  // ---------------------------------------------------------------- a list of items

  async healExtract(job: ExtractHealJob): Promise<ExtractHealResult> {
    const { bus, options, ledger, provider, redactor, driver } = this.deps;
    const log: string[] = [];
    let llmCalls = 0;
    let costUsd = 0;
    let final: HealOutcome = 'error';
    let failure = job.failure;
    let failureDetail = job.failureDetail;
    let previous: HealRequest['previous'] = null;
    const fieldNames = job.fields.map((field) => field.name);

    for (let attempt = 1; attempt <= options.budget.maxAttemptsPerStep; attempt++) {
      if (this.deps.isAborted()) break;
      const healId = `${String(job.index + 1).padStart(2, '0')}-${attempt}`;
      const healDir = `heals/${healId}`;
      bus.emit({ type: 'heal.started', index: job.index, healId, attempt, failure });
      const checks: Check[] = [];
      let usage: Usage = { ...ZERO_USAGE };
      let callCost = 0;
      let modelMs = 0;
      let captureMs = 0;
      let reason = '';
      let confidence: number | null = null;
      let rowsLocator: LocatorDescriptor | null = null;
      let fragile = false;
      const finishAttempt = (outcome: HealOutcome, message: string) => {
        final = outcome;
        log.push(`#${attempt} ${outcome}: ${message}`);
        bus.emit({ type: 'heal.finished', index: job.index, healId, attempt, outcome, failure, reason: reason || message, confidence, authored: job.failedSelector, locator: rowsLocator, fragile, blockerDismissed: false, provider: provider.name, model: provider.model, usage, costUsd: callCost, modelMs, captureMs, checks, artifacts: this.deps.trace ? healDir : null });
      };

      this.stage(job.index, healId, 'capture', 'start');
      let captured: Captured;
      try {
        captured = await this.capture('extract', []);
      } catch (error) {
        this.stage(job.index, healId, 'capture', 'fail', null, String((error as Error).message));
        finishAttempt('error', `the page could not be captured: ${String((error as Error).message).split('\n')[0]}`);
        break;
      }
      captureMs = captured.captureMs;
      this.stage(job.index, healId, 'capture', 'ok', captureMs, `${captured.tree.stats.refs} elements, ${captured.tree.stats.chars} characters`);

      const refused = ledger.admitCall(this.estimate(captured));
      if (refused) {
        checks.push({ name: 'budget', ok: false, detail: refused });
        finishAttempt('budget', refused);
        break;
      }

      const request: HealRequest = {
        mode: 'extract',
        stepKey: job.key,
        attempt,
        intent: job.intent,
        action: 'extract',
        authored: job.failedSelector,
        failure,
        failureDetail: redactor.scrub(failureDetail),
        fingerprint: job.rowsFingerprint,
        url: captured.url,
        title: captured.title,
        tree: captured.tree.text,
        refs: Array.from(captured.tree.refs.keys()),
        screenshot: captured.screenshot,
        previous,
        fields: job.fields.map((field) => ({ name: field.name, description: field.description, hint: field.hint })),
      };
      this.stage(job.index, healId, 'model', 'start', null, `${provider.name} ${provider.model}`);
      const call = await this.call(request, captured, this.deps.trace ? healDir : null);
      llmCalls += 1;
      usage = call.usage;
      callCost = call.costUsd;
      costUsd = Math.round((costUsd + call.costUsd) * 1e7) / 1e7;
      modelMs = call.modelMs;
      if (!call.result) {
        this.stage(job.index, healId, 'model', 'fail', modelMs, call.error);
        checks.push({ name: 'model answered', ok: false, detail: call.error ?? 'no answer' });
        finishAttempt('error', call.error ?? 'the model call failed');
        continue;
      }
      this.stage(job.index, healId, 'model', 'ok', modelMs, this.deps.provider.costReporting === 'none' ? 'tokens not reported' : `${usage.inputTokens} in, ${usage.outputTokens + usage.thoughtTokens} out`);
      const answer = call.result.answer as ExtractAnswer;
      reason = clipText(redactor.scrub(answer.reason), 300);
      confidence = answer.confidence;

      const problems = checkExtractAnswer(answer, request.refs, fieldNames);
      checks.push({ name: 'answer uses only listed elements', ok: problems.length === 0, detail: problems.map((problem) => `${problem.field}: ${problem.message}`).join('; ') || undefined });
      if (problems.length > 0) {
        previous = { answer, problem: problems.map((problem) => `${problem.field}: ${problem.message}`).join('; ') };
        finishAttempt('invalid', previous.problem);
        continue;
      }
      if (answer.outcome === 'absent') {
        finishAttempt('target-absent', reason || 'the model did not find the list on the page');
        break;
      }
      if (answer.outcome === 'unsure' || answer.confidence < options.minConfidence) {
        finishAttempt('unsure', reason || 'the model could not decide');
        break;
      }

      // ---- the repeated item
      const itemNode = captured.tree.refs.get(answer.item_ref!);
      this.stage(job.index, healId, 'locate', 'start', null, this.nodeLabel(itemNode));
      const itemFacts = itemNode ? await this.factsOf(itemNode) : null;
      let rows: AuthoredTarget | null = null;
      if (itemFacts) {
        // If the existing rows selector already selects this item first, keep it: nothing to heal there.
        const existing = await this.firstMatchPath(job.rowsAuthored);
        if (existing === itemFacts.path) rows = job.rowsAuthored;
        else {
          for (const candidate of itemCandidates(itemFacts)) {
            if (await this.selectsSiblingsStartingAt(candidate.locator, itemFacts.path)) {
              rows = candidate.locator;
              rowsLocator = candidate.locator;
              fragile = fragile || candidate.fragile;
              break;
            }
          }
        }
      }
      checks.push({ name: 'a locator selects the repeated items', ok: rows !== null, detail: rows === null ? 'no candidate matched the pointed item and its siblings' : describeLocator(rows) });
      if (rows === null || !itemFacts) {
        this.stage(job.index, healId, 'locate', 'fail');
        previous = { answer, problem: `[${answer.item_ref}] does not look like one item of a repeated list (no selector matches it and its siblings). Point at the container of ONE row or card.` };
        finishAttempt('invalid', previous.problem);
        continue;
      }

      // ---- each field, relative to the item
      const fieldTargets: Record<string, AuthoredTarget> = {};
      const healedFields: Record<string, LocatorDescriptor> = {};
      const fieldProblems: string[] = [];
      for (const field of job.fields) {
        const ref = answer.fields.find((item) => item.name === field.name)?.ref ?? null;
        const node = ref === null ? undefined : captured.tree.refs.get(ref);
        const facts = node ? await this.factsOf(node) : null;
        if (!facts) {
          fieldTargets[field.name] = field.existing;
          continue;
        }
        if (!facts.path.startsWith(`${itemFacts.path}/`) && facts.path !== itemFacts.path) {
          fieldProblems.push(`${field.name}: [${ref}] is not inside the item [${answer.item_ref}]`);
          fieldTargets[field.name] = field.existing;
          continue;
        }
        // Keep the existing selector when it already reads the pointed element.
        const existingPath = await this.firstMatchPath(field.existing, rows);
        if (existingPath === facts.path) {
          fieldTargets[field.name] = field.existing;
          continue;
        }
        const depth = facts.path.split('/').length - itemFacts.path.split('/').length;
        const chain = facts.ancestors.slice(0, Math.max(0, depth - 1)).reverse().map((ancestor) => ({ tag: ancestor.tag, nthOfType: ancestor.nthOfType, classes: ancestor.classes }));
        const relativeSteps = depth <= 0 ? [] : [...chain, { tag: facts.tag, nthOfType: facts.nthOfType, classes: facts.classes }];
        let chosen: LocatorCandidate | null = null;
        for (const candidate of fieldCandidates(facts, { relativeSteps, label: facts.precedingLabel })) {
          if (await this.readsFieldInEveryItem(rows, candidate.locator, facts)) {
            chosen = candidate;
            break;
          }
        }
        if (!chosen) {
          fieldProblems.push(`${field.name}: no selector inside the item reaches [${ref}]`);
          fieldTargets[field.name] = field.existing;
          continue;
        }
        fieldTargets[field.name] = chosen.locator;
        healedFields[field.name] = chosen.locator;
        fragile = fragile || chosen.fragile;
      }
      checks.push({ name: 'every pointed field is reachable inside the item', ok: fieldProblems.length === 0, detail: fieldProblems.join('; ') || undefined });
      for (const [name, fieldLocator] of Object.entries(healedFields)) checks.push({ name: `field "${name}" now read from ${describeLocator(fieldLocator)}`, ok: true });
      if (rowsLocator === null) rowsLocator = Object.values(healedFields)[0] ?? null;
      this.stage(job.index, healId, 'locate', fieldProblems.length === 0 ? 'ok' : 'fail', null, `items: ${describeLocator(rows)}; fields healed: ${Object.keys(healedFields).join(', ') || 'none'}`);

      // ---- validate: read every item and check the data against the schema
      this.stage(job.index, healId, 'validate', 'start');
      const read = await job.tryRead(rows, fieldTargets);
      checks.push({ name: 'data validates against the schema', ok: read.ok, detail: read.ok ? `${read.rowCount} items` : read.problem });
      if (read.ok) {
        this.stage(job.index, healId, 'validate', 'ok', null, `${read.rowCount} items`);
        finishAttempt('healed', reason || 'the list was located again');
        return { ok: true, rows: typeof rows === 'string' || rows === job.rowsAuthored ? null : rows, fields: healedFields, fragile, llmCalls, costUsd, log, final: 'healed', record: { provider: provider.name, model: provider.model, usage, costUsd, confidence, reason } };
      }
      this.stage(job.index, healId, 'validate', 'fail', null, read.problem);
      failure = 'invalid-data';
      failureDetail = read.problem;
      previous = { answer, problem: `reading the items with that answer failed: ${read.problem}${fieldProblems.length > 0 ? `. Also: ${fieldProblems.join('; ')}` : ''}` };
      finishAttempt('invalid', previous.problem);
      void driver;
    }
    return { ok: false, rows: null, fields: {}, fragile: false, llmCalls, costUsd, log, final, record: null };
  }

  /** DOM path of the first element a target matches, optionally inside the first row. */
  private async firstMatchPath(target: AuthoredTarget, rows?: AuthoredTarget): Promise<string | null> {
    try {
      const query = rows === undefined ? this.deps.driver.query(target) : this.deps.driver.query(rows).nth(0).within(target);
      if ((await query.count()) === 0) return null;
      if (rows !== undefined && (await query.count()) !== 1) return null;
      return await query.nth(0).evaluate(onElement('path'), null);
    } catch {
      return null;
    }
  }

  /**
   * A field locator is accepted when it matches exactly one element in every item
   * and, in the first item, that element is the pointed one. A wrapper or an inner
   * element with the same text counts as the same field (a cell and the link in it).
   */
  private async readsFieldInEveryItem(rows: AuthoredTarget, locator: LocatorDescriptor, facts: ElementFacts): Promise<boolean> {
    try {
      const rowsQuery = this.deps.driver.query(rows);
      const rowPaths = await rowsQuery.evaluateAll(onElements('paths'), null);
      if (rowPaths.length === 0) return false;
      const reads = await rowsQuery.within(locator).evaluateAll(onElements('readFields'), { rowPaths, attr: null });
      const perRow = new Array<number>(rowPaths.length).fill(0);
      for (const read of reads) {
        if (read.row < 0) return false;
        perRow[read.row] = (perRow[read.row] ?? 0) + 1;
      }
      if (perRow.some((count) => count !== 1)) return false;
      const first = reads.find((read) => read.row === 0);
      if (!first) return false;
      if (first.path === facts.path) return true;
      const nested = first.path.startsWith(`${facts.path}/`) || facts.path.startsWith(`${first.path}/`);
      return nested && facts.text !== null && first.value.trim() === facts.text.trim();
    } catch {
      return false;
    }
  }

  /** True when the locator's first match is the given item and every match shares its parent. */
  private async selectsSiblingsStartingAt(locator: LocatorDescriptor, itemPath: string): Promise<boolean> {
    try {
      const query = this.deps.driver.query(locator);
      if ((await query.count()) === 0) return false;
      const paths = await query.evaluateAll(onElements('paths'), null);
      if (paths[0] !== itemPath) return false;
      const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));
      const parent = parentOf(itemPath);
      return paths.every((path) => parentOf(path) === parent);
    } catch {
      return false;
    }
  }
}

/** Absolute URL of a link, or null for links that do not navigate (fragments, script URLs). */
function resolveHref(href: string, base: string): string | null {
  if (href.startsWith('#') || /^(javascript|mailto|tel):/i.test(href)) return null;
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

function tree(captured: Captured): PageTree {
  return captured.tree;
}

/**
 * The nearest ancestor (or the node itself) that is a dialog. A layer that merely
 * floats (a sticky header, a fixed toolbar) does not count: such layers hold the
 * page's own controls, and only what actually covers the target may be dismissed.
 */
function dialogAncestor(node: TreeNode): TreeNode | null {
  for (let current: TreeNode | null = node; current; current = current.parent) {
    if (current.role === 'dialog' || current.role === 'alertdialog') return current;
    if (current.states.includes('modal')) return current;
  }
  return null;
}

/**
 * Names that no dismissal may click, whatever they sit in: they end a session or
 * remove something. The risk patterns for gates are checked separately.
 */
const NOT_A_DISMISSAL = /\b(sign ?out|log ?out|unsubscribe|delete|remove|archive|deactivate|close (my |your |the )?account)\b/i;

function stripHash(url: string): string {
  const hash = url.indexOf('#');
  return hash >= 0 ? url.slice(0, hash) : url;
}

/** A URL for a message: origin and path only, since a query string can carry anything. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return 'another page';
  }
}

function hasAncestorWithId(node: TreeNode, backendId: number): boolean {
  for (let current: TreeNode | null = node; current; current = current.parent) {
    if (current.backendId === backendId) return true;
  }
  return false;
}

function isInside(node: TreeNode, container: TreeNode): boolean {
  for (let current: TreeNode | null = node; current; current = current.parent) {
    if (current === container) return true;
  }
  return false;
}

/** Only controls that open something may be clicked to reveal a hidden target. */
function looksLikeDisclosure(node: TreeNode): boolean {
  if (node.disabled) return false;
  if (node.tag === 'summary') return true;
  if (node.attrs['aria-haspopup'] !== undefined && node.attrs['aria-haspopup'] !== 'false') return true;
  if (node.attrs['aria-expanded'] === 'false') return true;
  if (node.role === 'tab' || node.role === 'combobox') return true;
  return false;
}

export type { PageRect };
