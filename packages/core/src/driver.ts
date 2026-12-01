import type { AuthoredTarget, LocatorDescriptor } from '@selfheal/protocol';

/**
 * The only way the engine touches a browser.
 *
 * Nothing in this file, and nothing that imports it, may mention a Playwright or
 * Puppeteer type. An adapter (see `playwright.ts`) implements this interface for one
 * framework. Screencast, input dispatch and the accessibility tree go through
 * `cdp()`, so they are the same under every adapter.
 */
export interface Driver {
  /** Adapter name, for diagnostics. */
  readonly name: string;
  url(): string;
  goto(url: string, options: { timeoutMs: number; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' }): Promise<void>;
  /** A lazy query. Nothing is resolved until a method on the result is called. */
  query(target: AuthoredTarget): ElementQuery;
  /** Runs a self-contained function in the page's main world. */
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Presses a key on the page's keyboard, not aimed at an element. */
  pressKey(key: string): Promise<void>;
  /** A Chrome DevTools Protocol session bound to this page. Created once, then reused. */
  cdp(): Promise<CdpSession>;
  /** Starts listening for a download. Call before the action that triggers it. */
  armDownload(): DownloadWatch;
  /** Registers a listener for main-frame navigations. Returns an unsubscribe function. */
  onNavigated(listener: (url: string) => void): () => void;
  /** True once the page has been closed. */
  isClosed(): boolean;
}

export interface ElementQuery {
  /** Number of elements currently matching. Never waits. */
  count(): Promise<number>;
  nth(index: number): ElementQuery;
  /** A query for `target` inside each match of this one. */
  within(target: AuthoredTarget): ElementQuery;
  /** Runs a function on the single match. Rejects when there is not exactly one. */
  evaluate<A, R>(fn: (element: Element, arg: A) => R, arg: A): Promise<R>;
  /** Runs a function on all matches at once. */
  evaluateAll<A, R>(fn: (elements: Element[], arg: A) => R, arg: A): Promise<R>;
  /** Performs an action the way the framework would, with its own actionability checks. */
  act(action: ActionSpec, options: { timeoutMs: number }): Promise<void>;
  /** The target this query was built from, for messages. */
  readonly target: AuthoredTarget;
}

export type ActionSpec =
  | { kind: 'click' }
  | { kind: 'fill'; value: string }
  | { kind: 'select'; value: string }
  | { kind: 'check' }
  | { kind: 'uncheck' }
  | { kind: 'press'; key: string }
  | { kind: 'hover' };

/**
 * Thrown by `ElementQuery.act` when the action did not complete in time.
 *
 * `dispatched` says whether the action reached the page before the timeout. A click
 * that was dispatched and then waited on a slow navigation has happened; it must
 * never be repeated. Adapters set it from what the framework reports.
 */
export class ActionError extends Error {
  readonly dispatched: boolean;
  constructor(message: string, dispatched: boolean, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ActionError';
    this.dispatched = dispatched;
  }
}

export interface CdpSession {
  send<R = unknown>(method: string, params?: Record<string, unknown>): Promise<R>;
  on(event: string, handler: (params: any) => void): void;
  off(event: string, handler: (params: any) => void): void;
  detach(): Promise<void>;
}

export interface DownloadInfo {
  url: string;
  suggestedFilename: string;
}

export interface DownloadWatch {
  /** Resolves with the download, or null when none started within the time. */
  wait(timeoutMs: number): Promise<DownloadInfo | null>;
  /** The download seen so far, if any. */
  seen(): DownloadInfo | null;
  dispose(): void;
}

export type { AuthoredTarget, LocatorDescriptor };
