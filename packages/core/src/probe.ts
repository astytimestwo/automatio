import type { ActionKind, FailureClass } from '@selfheal/protocol';
import type { CdpSession, Driver, ElementQuery } from './driver.ts';
import { type ElementBrief, type ProbeInfo, type RiskConfigInPage, onElement, onElements } from './inpage.ts';

export type ProbeState = 'ok' | Extract<FailureClass, 'not-found' | 'ambiguous' | 'covered' | 'hidden' | 'disabled'>;

export interface ProbeSnapshot {
  state: ProbeState;
  count: number;
  /** Present when exactly one element matched. */
  info: ProbeInfo | null;
  /** Present when several matched: a short description of the first few. */
  matches: ElementBrief[];
  message: string;
}

/**
 * Turns "how many matched and what does the match look like" into a failure class.
 * The remedy differs by class: a covered target usually means a blocker to dismiss,
 * not a selector to replace.
 */
export function classify(action: ActionKind, count: number, info: ProbeInfo | null): { state: ProbeState; message: string } {
  if (count === 0) return { state: 'not-found', message: 'no element matches' };
  if (count > 1) return { state: 'ambiguous', message: `${count} elements match` };
  if (!info) return { state: 'not-found', message: 'the element went away while it was being inspected' };
  if (!info.visible) return { state: 'hidden', message: 'the element is not visible' };
  if (action === 'fill' || action === 'select') {
    if (!info.enabled) return { state: 'disabled', message: 'the element is disabled' };
    if (!info.editable) return { state: 'disabled', message: 'the element cannot be edited' };
    return { state: 'ok', message: '' };
  }
  if (action === 'wait' || action === 'extract') return { state: 'ok', message: '' };
  if (!info.enabled) return { state: 'disabled', message: 'the element is disabled' };
  if (info.covered) {
    const cover = info.cover;
    const what = cover ? `<${cover.tag}>${cover.name ? ` "${cover.name}"` : cover.text ? ` "${cover.text.slice(0, 40)}"` : ''}` : 'another element';
    return { state: 'covered', message: `the element is covered by ${what}` };
  }
  return { state: 'ok', message: '' };
}

/** One look at the page, without waiting. */
export async function probeOnce(query: ElementQuery, action: ActionKind, risk: RiskConfigInPage, scroll = true): Promise<ProbeSnapshot> {
  let count: number;
  try {
    count = await query.count();
  } catch (error) {
    // An invalid selector is the author's bug, not a page change: surface it as is.
    if (/selector|parse|syntax|unexpected token|unknown engine/i.test(String(error))) throw error;
    count = 0;
  }
  if (count === 0) return { ...classify(action, 0, null), count, info: null, matches: [] };
  if (count > 1) {
    let matches: ElementBrief[] = [];
    try {
      matches = await query.evaluateAll(onElements('briefAll'), { limit: 5 });
    } catch {
      // The elements may have gone away between the two calls.
    }
    return { ...classify(action, count, null), count, info: null, matches };
  }
  try {
    const info = await query.evaluate(onElement('probe'), { action, scroll, risk });
    return { ...classify(action, 1, info), count, info, matches: [] };
  } catch {
    return { ...classify(action, 1, null), count: 0, info: null, matches: [] };
  }
}

const TRACKED_TYPES = new Set(['Document', 'XHR', 'Fetch', 'Script', 'Stylesheet']);
/** A request older than this is treated as a long poll and no longer counts as "loading". */
const STALE_REQUEST_MS = 12000;

/**
 * Knows whether the page is still loading: a navigation just happened or requests
 * for documents, scripts, styles or data are in flight.
 *
 * Detection uses it so that a merely slow page does not turn into a paid heal: the
 * detection budget only runs down while the page is quiet.
 */
export class BusyTracker {
  private readonly inflight = new Map<string, { started: number; type: string }>();
  private lastActivity = 0;
  private session: CdpSession | null = null;
  private readonly handlers: Array<[string, (params: any) => void]> = [];

  async attach(session: CdpSession): Promise<void> {
    this.session = session;
    const on = (event: string, handler: (params: any) => void) => {
      session.on(event, handler);
      this.handlers.push([event, handler]);
    };
    on('Network.requestWillBeSent', (params) => {
      if (!TRACKED_TYPES.has(params.type)) return;
      if (typeof params.request?.url === 'string' && params.request.url.startsWith('data:')) return;
      this.inflight.set(params.requestId, { started: Date.now(), type: params.type });
      this.lastActivity = Date.now();
    });
    const done = (params: any) => {
      if (this.inflight.delete(params.requestId)) this.lastActivity = Date.now();
    };
    on('Network.loadingFinished', done);
    on('Network.loadingFailed', done);
    // A fetch whose body the page never reads does not report "finished" until it is
    // garbage-collected, and a streaming response never does. For data requests the
    // server's answer is the signal; the short grace period in isBusy covers the
    // moment the page needs to render it.
    on('Network.responseReceived', (params) => {
      const request = this.inflight.get(params.requestId);
      if (request && (request.type === 'Fetch' || request.type === 'XHR')) done(params);
    });
    // A document request that turns into a download never "finishes loading" as a page.
    const dropDocuments = () => {
      for (const [id, request] of this.inflight) {
        if (request.type === 'Document') this.inflight.delete(id);
      }
      this.lastActivity = Date.now();
    };
    on('Page.downloadWillBegin', dropDocuments);
    on('Page.frameStoppedLoading', dropDocuments);
    on('Page.frameNavigated', (params) => {
      if (!params.frame?.parentId) {
        this.inflight.clear();
        this.lastActivity = Date.now();
      }
    });
    await session.send('Network.enable');
    await session.send('Page.enable');
  }

  detach(): void {
    for (const [event, handler] of this.handlers) this.session?.off(event, handler);
    this.handlers.length = 0;
  }

  noteNavigation(): void {
    this.lastActivity = Date.now();
  }

  /** True while something is loading, or finished loading a moment ago (the DOM may still be updating). */
  isBusy(now = Date.now()): boolean {
    for (const [id, request] of this.inflight) {
      if (now - request.started > STALE_REQUEST_MS) this.inflight.delete(id);
    }
    if (this.inflight.size > 0) return true;
    return now - this.lastActivity < 200;
  }

  /** Waits until the page is quiet, or until the time is up. */
  async waitIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.isBusy()) return true;
      await sleep(40);
    }
    return !this.isBusy();
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Severity used to pick which failure to report when several candidates failed differently. */
const SEVERITY: Record<ProbeState, number> = { ok: 9, covered: 5, disabled: 4, hidden: 3, ambiguous: 2, 'not-found': 1 };

export function moreInformative(a: ProbeState, b: ProbeState): boolean {
  return SEVERITY[a] > SEVERITY[b];
}

export interface WaitBudget {
  /** Quiet time allowed before the failure is final. */
  quietMs: number;
  /** Hard limit, however busy the page is. */
  maxMs: number;
}

/**
 * Runs `look` repeatedly until it reports success or the budget is spent. Time only
 * counts against `quietMs` while the page is not loading.
 */
export async function pollUntil<T>(look: () => Promise<{ done: boolean; value: T }>, budget: WaitBudget, busy: BusyTracker | null, isAborted: () => boolean): Promise<{ value: T; elapsedMs: number; timedOut: boolean }> {
  const started = Date.now();
  let quiet = 0;
  let last = started;
  let delay = 30;
  for (;;) {
    const result = await look();
    const now = Date.now();
    if (result.done) return { value: result.value, elapsedMs: now - started, timedOut: false };
    if (!busy || !busy.isBusy(now)) quiet += now - last;
    last = now;
    if (quiet >= budget.quietMs || now - started >= budget.maxMs || isAborted()) return { value: result.value, elapsedMs: now - started, timedOut: true };
    await sleep(delay);
    // Count the sleep as quiet time only if the page stayed quiet through it.
    const after = Date.now();
    if (!busy || !busy.isBusy(after)) quiet += after - last;
    last = after;
    delay = Math.min(200, Math.round(delay * 1.6));
  }
}

export type { Driver };
