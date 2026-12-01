import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  type AuthoredTarget,
  type BlockerHandler,
  CacheEntry,
  CacheFile,
  type Fingerprint,
  type HealRecord,
  type HistoryItem,
  type LocatorDescriptor,
  cacheFileName,
  emptyCacheFile,
  stableStringify,
  type ActionKind,
} from '@selfheal/protocol';

const HISTORY_LIMIT = 10;

export class CacheFormatError extends Error {
  constructor(file: string, detail: string) {
    super(`The selector cache ${file} is not valid: ${detail}. Fix or delete the file.`);
    this.name = 'CacheFormatError';
  }
}

/** Which locators a step should try, in order. */
export interface Resolution {
  /** The cached heal, when one exists. Tried first. */
  cached: HealRecord | null;
  /** The selector written in the script. Tried second. */
  authored: AuthoredTarget | null;
}

/**
 * One workflow's selector cache: a human-readable JSON file that is meant to be
 * committed. A heal is in effect a code change made by a model, so it has to show
 * up in a diff.
 *
 * Writes are atomic (temporary file, then rename) and happen only when the content
 * changed, so an unchanged run leaves the file untouched.
 */
export class SelectorCache {
  readonly file: string;
  readonly workflow: string;
  readonly mode: 'readwrite' | 'readonly' | 'off';
  private data: CacheFile;
  private lastWritten: string | null = null;
  /** Number of entries written during this run. */
  writes = 0;

  constructor(options: { dir: string; workflow: string; mode: 'readwrite' | 'readonly' | 'off' }) {
    this.workflow = options.workflow;
    this.mode = options.mode;
    this.file = resolve(options.dir, cacheFileName(options.workflow));
    this.data = emptyCacheFile(options.workflow);
    if (this.mode !== 'off') this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    const raw = readFileSync(this.file, 'utf8');
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (error) {
      throw new CacheFormatError(this.file, `it is not JSON (${String(error)})`);
    }
    const parsed = CacheFile.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new CacheFormatError(this.file, `${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'schema mismatch'}`);
    }
    this.data = parsed.data;
    this.lastWritten = stableStringify(this.data);
  }

  get(key: string): CacheEntry | undefined {
    return this.data.steps[key];
  }

  entries(): Array<[string, CacheEntry]> {
    return Object.entries(this.data.steps);
  }

  handlers(): BlockerHandler[] {
    return this.data.handlers;
  }

  /** Resolution order for a step: the cached heal if there is one, then the authored selector, then a new heal. */
  resolution(key: string, authored: AuthoredTarget | null): Resolution {
    const entry = this.mode === 'off' ? undefined : this.data.steps[key];
    return { cached: entry?.heal ?? null, authored };
  }

  private ensure(key: string, seed: { action: ActionKind; intent: string; authored: AuthoredTarget | null; scope?: string }): CacheEntry {
    let entry = this.data.steps[key];
    if (!entry) {
      entry = { action: seed.action, intent: seed.intent, authored: seed.authored, fingerprint: null, heal: null, history: [] };
      if (seed.scope !== undefined) entry.scope = seed.scope;
      this.data.steps[key] = entry;
    } else {
      // The script is the source of truth for these three.
      entry.action = seed.action;
      entry.intent = seed.intent;
      entry.authored = seed.authored;
      if (seed.scope !== undefined) entry.scope = seed.scope;
    }
    return entry;
  }

  private pushHistory(entry: CacheEntry, item: HistoryItem): void {
    entry.history.push(item);
    if (entry.history.length > HISTORY_LIMIT) entry.history.splice(0, entry.history.length - HISTORY_LIMIT);
  }

  /** Records what the step acted on. Returns true when the stored fingerprint changed. */
  recordFingerprint(key: string, seed: { action: ActionKind; intent: string; authored: AuthoredTarget | null; scope?: string }, fingerprint: Fingerprint): boolean {
    if (this.mode !== 'readwrite') return false;
    const entry = this.ensure(key, seed);
    const before = JSON.stringify(entry.fingerprint);
    const after = JSON.stringify(fingerprint);
    if (before === after) return false;
    entry.fingerprint = fingerprint;
    return true;
  }

  recordHeal(key: string, seed: { action: ActionKind; intent: string; authored: AuthoredTarget | null; scope?: string }, heal: HealRecord, fingerprint: Fingerprint | null): void {
    if (this.mode !== 'readwrite') return;
    const entry = this.ensure(key, seed);
    entry.heal = heal;
    if (fingerprint) entry.fingerprint = fingerprint;
    this.pushHistory(entry, {
      at: heal.healedAt,
      event: 'healed',
      from: typeof seed.authored === 'string' ? seed.authored : seed.authored ? JSON.stringify(seed.authored) : null,
      to: heal.locator,
      model: heal.model,
      costUsd: heal.costUsd,
    });
    this.writes += 1;
  }

  /** A cached heal stopped working while the authored selector works again: forget the heal. */
  dropStaleHeal(key: string, note: string): LocatorDescriptor | null {
    const entry = this.data.steps[key];
    if (!entry?.heal) return null;
    const dropped = entry.heal.locator;
    if (this.mode === 'readwrite') {
      this.pushHistory(entry, { at: new Date().toISOString(), event: 'stale-dropped', from: null, to: dropped, model: null, costUsd: null, note });
      entry.heal = null;
      this.writes += 1;
    }
    return dropped;
  }

  addHandler(handler: BlockerHandler): boolean {
    if (this.mode !== 'readwrite') return false;
    const same = this.data.handlers.find((existing) => JSON.stringify(existing.trigger) === JSON.stringify(handler.trigger));
    if (same) {
      same.dismiss = handler.dismiss;
      return false;
    }
    this.data.handlers.push(handler);
    this.writes += 1;
    return true;
  }

  /** Writes the file if its content changed. Returns true when it wrote. */
  flush(): boolean {
    if (this.mode !== 'readwrite') return false;
    const empty = Object.keys(this.data.steps).length === 0 && this.data.handlers.length === 0;
    if (empty && this.lastWritten === null) return false;
    const text = stableStringify(this.data);
    if (text === this.lastWritten) return false;
    writeAtomic(this.file, text);
    this.lastWritten = text;
    return true;
  }
}

/** Writes through a temporary file in the same directory, then renames over the target. */
export function writeAtomic(file: string, content: string | Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    writeFileSync(temp, content);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Removes one entry's heal, or the whole entry, from a cache file on disk. Used by the debugger's Cache tab. */
export function deleteCacheEntry(file: string, key: string, what: 'heal' | 'entry' | 'handler'): boolean {
  if (!existsSync(file)) return false;
  const parsed = CacheFile.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!parsed.success) return false;
  const data = parsed.data;
  if (what === 'handler') {
    const before = data.handlers.length;
    data.handlers = data.handlers.filter((handler) => handler.id !== key);
    if (data.handlers.length === before) return false;
  } else {
    const entry = data.steps[key];
    if (!entry) return false;
    if (what === 'entry') delete data.steps[key];
    else if (entry.heal) {
      entry.history.push({ at: new Date().toISOString(), event: 'deleted', from: null, to: entry.heal.locator, model: null, costUsd: null });
      entry.heal = null;
    } else return false;
  }
  writeAtomic(file, stableStringify(data));
  return true;
}

export { CacheEntry };
