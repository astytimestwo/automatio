import type { AuthoredTarget, LocatorDescriptor } from '@selfheal/protocol';
import { ActionError, type ActionSpec, type CdpSession, type DownloadInfo, type DownloadWatch, type Driver, type ElementQuery } from './driver.ts';
import { LIBRARY_EXPRESSION, libraryEntryOf } from './inpage.ts';

/**
 * Playwright adapter.
 *
 * The structural types below describe the small part of Playwright's `Page` and
 * `Locator` that the adapter calls. A real Playwright page satisfies them, and no
 * Playwright type leaves this file.
 */
export interface PlaywrightLocatorLike {
  count(): Promise<number>;
  nth(index: number): PlaywrightLocatorLike;
  locator(selector: string): PlaywrightLocatorLike;
  getByRole(role: any, options?: { name?: string | RegExp; exact?: boolean; disabled?: boolean }): PlaywrightLocatorLike;
  getByLabel(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByPlaceholder(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  evaluate(fn: any, arg?: any, options?: { timeout?: number }): Promise<any>;
  evaluateAll(fn: any, arg?: any): Promise<any>;
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(value: any, options?: { timeout?: number }): Promise<any>;
  check(options?: { timeout?: number }): Promise<void>;
  uncheck(options?: { timeout?: number }): Promise<void>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  hover(options?: { timeout?: number }): Promise<void>;
}

export interface PlaywrightPageLike {
  url(): string;
  goto(url: string, options?: { timeout?: number; waitUntil?: any }): Promise<unknown>;
  locator(selector: string): PlaywrightLocatorLike;
  getByRole(role: any, options?: { name?: string | RegExp; exact?: boolean; disabled?: boolean }): PlaywrightLocatorLike;
  getByLabel(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByPlaceholder(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string, options?: { exact?: boolean }): PlaywrightLocatorLike;
  evaluate(fn: any, arg?: any): Promise<any>;
  evaluateHandle(fn: any, arg?: any): Promise<any>;
  keyboard: { press(key: string): Promise<void> };
  context(): { newCDPSession(page: any): Promise<any> };
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
  mainFrame(): unknown;
  isClosed(): boolean;
}

type Root = Pick<PlaywrightLocatorLike, 'locator' | 'getByRole' | 'getByLabel' | 'getByPlaceholder' | 'getByText'>;

function cssAttr(attr: string, value: string): string {
  return `[${attr}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`;
}

function resolve(root: Root, target: AuthoredTarget): PlaywrightLocatorLike {
  if (typeof target === 'string') return root.locator(target);
  switch (target.by) {
    case 'testid':
      return root.locator(`css=${cssAttr(target.attr, target.value)}`);
    case 'role': {
      const options: { name?: string; exact?: boolean; disabled?: boolean } = {};
      if (target.name !== undefined) {
        options.name = target.name;
        options.exact = target.exact ?? true;
      }
      if (target.disabled !== undefined) options.disabled = target.disabled;
      return root.getByRole(target.role, options);
    }
    case 'label':
      return root.getByLabel(target.text, { exact: target.exact ?? true });
    case 'placeholder':
      return root.getByPlaceholder(target.text, { exact: target.exact ?? true });
    case 'text':
      return root.getByText(target.text, { exact: target.exact ?? true });
    case 'css':
      return root.locator(`css=${target.value}`);
    case 'column':
      // Resolved by PlaywrightQuery.within, which knows the row scope.
      throw new Error('a "column" locator is only valid inside a row scope');
    case 'labelled':
      return root.locator(`xpath=.//*[normalize-space(.)=${xpathLiteral(target.label)}]/following-sibling::*[1]`);
  }
}

function xpathLiteral(text: string): string {
  if (!text.includes('"')) return `"${text}"`;
  if (!text.includes("'")) return `'${text}'`;
  return `concat(${text
    .split('"')
    .map((part) => `"${part}"`)
    .join(`, '"', `)})`;
}

/**
 * A handle to the in-page library, kept per document. With it a probe sends a few
 * bytes instead of the library's whole source. The handle lives in DevTools' object
 * table, not in any page global, so the page cannot see it. It dies with the
 * document; the next call simply makes a new one.
 */
class LibraryHandle {
  /** The handle, once it exists. */
  ready: unknown = null;
  private pending = false;
  private generation = 0;
  private readonly page: PlaywrightPageLike;

  constructor(page: PlaywrightPageLike) {
    this.page = page;
  }

  /**
   * Starts making the handle in the background. The first call in a new document
   * does not wait for it, so a page that gets a single probe pays nothing extra.
   */
  warm(): void {
    if (this.ready !== null || this.pending) return;
    this.pending = true;
    const generation = this.generation;
    this.page.evaluateHandle(LIBRARY_EXPRESSION).then(
      (handle) => {
        this.pending = false;
        if (generation === this.generation) this.ready = handle;
      },
      () => {
        this.pending = false;
      },
    );
  }

  drop(): void {
    this.ready = null;
    this.generation += 1;
  }
}

class PlaywrightQuery implements ElementQuery {
  readonly target: AuthoredTarget;
  private readonly page: PlaywrightPageLike;
  private readonly library: LibraryHandle;
  private readonly build: () => PlaywrightLocatorLike;
  /** Set for `column` descriptors: the row query and the header to look up. */
  private readonly column: { rows: PlaywrightQuery; header: string; index: number | null } | null;

  constructor(page: PlaywrightPageLike, library: LibraryHandle, target: AuthoredTarget, build: () => PlaywrightLocatorLike, column: { rows: PlaywrightQuery; header: string; index: number | null } | null = null) {
    this.page = page;
    this.library = library;
    this.target = target;
    this.build = build;
    this.column = column;
  }

  /**
   * A `column` descriptor names a header, not a position. The position is looked up
   * in the page each time, then the cell is addressed inside each row.
   */
  private async locator(): Promise<PlaywrightLocatorLike | null> {
    if (!this.column) return this.build();
    const rowsLocator = await this.column.rows.locator();
    if (!rowsLocator) return null;
    const rowScope = this.column.index === null ? rowsLocator : rowsLocator.nth(this.column.index);
    if ((await rowsLocator.count()) === 0) return null;
    const columnIndex: number = await rowsLocator.nth(0).evaluate((row: Element, header: string) => {
      const norm = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const table = row.closest('table, [role="table"], [role="grid"]');
      if (!table) return -1;
      const headerCells = Array.from(table.querySelectorAll('thead th, thead td, [role="columnheader"]'));
      const cells = headerCells.length > 0 ? headerCells : Array.from(table.querySelectorAll('tr:first-child > th'));
      let position = 0;
      for (const cell of cells) {
        if (norm(cell.textContent) === norm(header)) return position;
        position += Number(cell.getAttribute('colspan') ?? '1') || 1;
      }
      return -1;
    }, this.column.header);
    if (columnIndex < 0) return null;
    return rowScope.locator(`css=:scope > :is(td, th, [role="cell"], [role="gridcell"], [role="rowheader"]):nth-child(${columnIndex + 1})`);
  }

  async count(): Promise<number> {
    const locator = await this.locator();
    return locator ? locator.count() : 0;
  }

  nth(index: number): ElementQuery {
    if (this.column) return new PlaywrightQuery(this.page, this.library, this.target, this.build, { ...this.column, index });
    return new PlaywrightQuery(this.page, this.library, this.target, () => this.build().nth(index));
  }

  within(target: AuthoredTarget): ElementQuery {
    if (typeof target !== 'string' && target.by === 'column') {
      return new PlaywrightQuery(this.page, this.library, target, this.build, { rows: this, header: target.header, index: null });
    }
    return new PlaywrightQuery(this.page, this.library, target, () => resolve(this.build(), target));
  }

  async evaluate<A, R>(fn: (element: Element, arg: A) => R, arg: A): Promise<R> {
    const locator = await this.locator();
    if (!locator) throw new Error(`no element matches ${JSON.stringify(this.target)}`);
    // A short timeout: callers check `count()` first, so a wait here means the element just went away.
    return locator.evaluate(fn, arg, { timeout: 2000 });
  }

  async evaluateAll<A, R>(fn: (elements: Element[], arg: A) => R, arg: A): Promise<R> {
    const locator = await this.locator();
    const entry = libraryEntryOf(fn);
    if (!locator) {
      // Nothing can match (a column that does not exist): the answer for "no elements", computed in the page.
      if (entry) return this.page.evaluate(([expression, name, value]: [string, string, A]) => (0, eval)(expression)[name]([], value), [LIBRARY_EXPRESSION, entry, arg]);
      return fn([], arg);
    }
    if (entry) {
      const library = this.library.ready;
      if (library !== null) {
        // Fast path: call the library entry through the per-document handle.
        try {
          return await locator.evaluateAll(([...elements], [lib, name, value]: [Record<string, (els: Element[], a: A) => R>, string, A]) => lib[name]!(elements, value), [library, entry, arg]);
        } catch {
          // The document changed under the handle (or the call failed for another reason):
          // forget the handle and run the self-contained function, which reports real errors.
          this.library.drop();
        }
      } else this.library.warm();
    }
    return locator.evaluateAll(fn, arg);
  }

  async act(action: ActionSpec, options: { timeoutMs: number }): Promise<void> {
    const locator = await this.locator();
    if (!locator) throw new ActionError(`no element matches ${JSON.stringify(this.target)}`, false);
    const timeout = { timeout: options.timeoutMs };
    try {
      switch (action.kind) {
        case 'click':
          return await locator.click(timeout);
        case 'fill':
          return await locator.fill(action.value, timeout);
        case 'select':
          await locator.selectOption(action.value, timeout);
          return;
        case 'check':
          return await locator.check(timeout);
        case 'uncheck':
          return await locator.uncheck(timeout);
        case 'press':
          return await locator.press(action.key, timeout);
        case 'hover':
          return await locator.hover(timeout);
      }
    } catch (error) {
      throw new ActionError(firstLine(error), wasDispatched(error), { cause: error });
    }
  }
}

function firstLine(error: unknown): string {
  return String((error as Error)?.message ?? error).split('\n')[0] ?? '';
}

/**
 * Playwright's error carries a call log. Once it says the action was performed, the
 * page has received it, even if Playwright then timed out waiting for a navigation
 * that the action started. "performing" without "done" is treated as dispatched
 * too: repeating a click that may have happened is worse than not retrying it.
 */
export function wasDispatched(error: unknown): boolean {
  const text = String((error as Error)?.message ?? error);
  return /action done|waiting for scheduled navigations|performing (click|press|check|uncheck|hover|fill|select) action|navigated to/i.test(text);
}

class PlaywrightDriver implements Driver {
  readonly name = 'playwright';
  private readonly page: PlaywrightPageLike;
  private readonly library: LibraryHandle;
  private session: Promise<CdpSession> | null = null;

  constructor(page: PlaywrightPageLike) {
    this.page = page;
    this.library = new LibraryHandle(page);
    // A new document means a new JavaScript world: the old handle is gone.
    page.on('framenavigated', (frame: unknown) => {
      if (frame === page.mainFrame()) this.library.drop();
    });
  }

  url(): string {
    return this.page.url();
  }

  async goto(url: string, options: { timeoutMs: number; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' }): Promise<void> {
    await this.page.goto(url, { timeout: options.timeoutMs, waitUntil: options.waitUntil ?? 'load' });
  }

  query(target: AuthoredTarget): ElementQuery {
    if (typeof target !== 'string' && (target.by === 'column' || target.by === 'labelled')) {
      throw new Error(`a "${target.by}" locator is only valid inside a scope`);
    }
    return new PlaywrightQuery(this.page, this.library, target, () => resolve(this.page, target));
  }

  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R> {
    return this.page.evaluate(fn, arg);
  }

  pressKey(key: string): Promise<void> {
    return this.page.keyboard.press(key);
  }

  cdp(): Promise<CdpSession> {
    this.session ??= this.page
      .context()
      .newCDPSession(this.page)
      .then(
        (session: any): CdpSession => ({
          send: (method, params) => session.send(method, params),
          on: (event, handler) => void session.on(event, handler),
          off: (event, handler) => void session.off(event, handler),
          detach: () => session.detach(),
        }),
      );
    return this.session;
  }

  armDownload(): DownloadWatch {
    let seen: DownloadInfo | null = null;
    const waiters: Array<(info: DownloadInfo) => void> = [];
    const listener = (download: any) => {
      seen = { url: String(download.url()), suggestedFilename: String(download.suggestedFilename()) };
      for (const waiter of waiters.splice(0)) waiter(seen);
    };
    this.page.on('download', listener);
    return {
      seen: () => seen,
      wait: (timeoutMs) => {
        if (seen) return Promise.resolve(seen);
        return new Promise((resolvePromise) => {
          const timer = setTimeout(() => resolvePromise(null), timeoutMs);
          waiters.push((info) => {
            clearTimeout(timer);
            resolvePromise(info);
          });
        });
      },
      dispose: () => void this.page.off('download', listener),
    };
  }

  onNavigated(listener: (url: string) => void): () => void {
    const handler = (frame: any) => {
      if (frame === this.page.mainFrame()) listener(String(frame.url()));
    };
    this.page.on('framenavigated', handler);
    return () => void this.page.off('framenavigated', handler);
  }

  isClosed(): boolean {
    return this.page.isClosed();
  }
}

/** True when `value` looks like a Playwright page. */
export function isPlaywrightPage(value: unknown): value is PlaywrightPageLike {
  const page = value as Partial<PlaywrightPageLike> | null;
  return !!page && typeof page.locator === 'function' && typeof page.getByRole === 'function' && typeof page.context === 'function' && typeof page.mainFrame === 'function' && typeof page.evaluateHandle === 'function';
}

export function playwrightDriver(page: PlaywrightPageLike): Driver {
  return new PlaywrightDriver(page);
}

export type { LocatorDescriptor };
