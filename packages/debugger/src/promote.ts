import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { AuthoredTarget, CacheFile, type LocatorDescriptor, describeLocator, stableStringify } from '@selfheal/protocol';
import { locatorAsCode } from './traces.ts';

/**
 * Promotion: moving cached heals into the script's source.
 *
 * A heal lives in the cache so that a run survives the moment a selector breaks.
 * Later, an author may want the fix in the code itself. This module finds the step
 * in the source by its intent and its written selector, and replaces the selector
 * with the healed locator. It only ever proposes an edit when the source says, in
 * plain literals, exactly what the cache recorded; everything else is listed for a
 * person to do by hand. Nothing here runs a model or a browser.
 */

// ---------------------------------------------------------------- reading source

export type Token =
  | { kind: 'string'; start: number; end: number; value: string }
  /** A template literal with `${…}` in it: only the text between the substitutions is known. */
  | { kind: 'template'; start: number; end: number; parts: string[] }
  | { kind: 'word'; start: number; end: number; text: string }
  | { kind: 'punct'; start: number; end: number; text: string }
  | { kind: 'regex'; start: number; end: number };

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' };

/** Reads one escape sequence that starts at `source[at]` (the character after the backslash). */
function readEscape(source: string, at: number): { text: string; next: number } {
  const ch = source[at] ?? '';
  if (ch === 'u') {
    if (source[at + 1] === '{') {
      const close = source.indexOf('}', at);
      const code = Number.parseInt(source.slice(at + 2, close), 16);
      if (close > 0 && Number.isFinite(code)) return { text: String.fromCodePoint(code), next: close + 1 };
    }
    const code = Number.parseInt(source.slice(at + 1, at + 5), 16);
    if (Number.isFinite(code)) return { text: String.fromCharCode(code), next: at + 5 };
  }
  if (ch === 'x') {
    const code = Number.parseInt(source.slice(at + 1, at + 3), 16);
    if (Number.isFinite(code)) return { text: String.fromCharCode(code), next: at + 3 };
  }
  if (ch === '\r' && source[at + 1] === '\n') return { text: '', next: at + 2 };
  if (ch === '\n' || ch === '\r') return { text: '', next: at + 1 };
  return { text: ESCAPES[ch] ?? ch, next: at + 1 };
}

/** Reads a template literal that starts at the backtick at `start`. */
function readTemplate(source: string, start: number): { end: number; parts: string[] } {
  const parts: string[] = [];
  let text = '';
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '`') return { end: i + 1, parts: [...parts, text] };
    if (ch === '\\') {
      const escape = readEscape(source, i + 1);
      text += escape.text;
      i = escape.next;
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') {
      parts.push(text);
      text = '';
      // Skip the expression, minding nested braces, strings and templates.
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        const inner = source[i]!;
        if (inner === '{') depth += 1;
        else if (inner === '}') depth -= 1;
        else if (inner === '`') {
          i = readTemplate(source, i).end;
          continue;
        } else if (inner === "'" || inner === '"') {
          i += 1;
          while (i < source.length && source[i] !== inner && source[i] !== '\n') i += source[i] === '\\' ? 2 : 1;
        }
        i += 1;
      }
      continue;
    }
    text += ch;
    i += 1;
  }
  return { end: source.length, parts: [...parts, text] };
}

/**
 * A small scanner for JavaScript and TypeScript source. It knows comments, strings,
 * template literals and regular expressions, which is what it takes to find string
 * literals reliably; it does not build a syntax tree.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  let i = 0;
  const regexMayStart = (): boolean => {
    const last = tokens[tokens.length - 1];
    if (!last) return true;
    if (last.kind === 'punct') return last.text !== ')' && last.text !== ']';
    if (last.kind === 'word') return REGEX_AFTER_WORD.has(last.text);
    return false;
  };
  while (i < length) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? length : end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let value = '';
      let j = i + 1;
      while (j < length && source[j] !== ch && source[j] !== '\n') {
        if (source[j] === '\\') {
          const escape = readEscape(source, j + 1);
          value += escape.text;
          j = escape.next;
        } else {
          value += source[j];
          j += 1;
        }
      }
      tokens.push({ kind: 'string', start: i, end: Math.min(length, j + 1), value });
      i = j + 1;
      continue;
    }
    if (ch === '`') {
      const template = readTemplate(source, i);
      if (template.parts.length === 1) tokens.push({ kind: 'string', start: i, end: template.end, value: template.parts[0]! });
      else tokens.push({ kind: 'template', start: i, end: template.end, parts: template.parts });
      i = template.end;
      continue;
    }
    if (ch === '/' && regexMayStart()) {
      // A regular expression ends on the same line; if this one does not, it was a division.
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < length && source[j] !== '\n') {
        const at = source[j]!;
        if (at === '\\') j += 1;
        else if (at === '[') inClass = true;
        else if (at === ']') inClass = false;
        else if (at === '/' && !inClass) {
          closed = true;
          break;
        }
        j += 1;
      }
      if (closed) {
        j += 1;
        while (j < length && /[a-z]/i.test(source[j]!)) j += 1;
        tokens.push({ kind: 'regex', start: i, end: j });
        i = j;
        continue;
      }
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i + 1;
      while (j < length && /[A-Za-z0-9_$.]/.test(source[j]!) && !(source[j] === '.' && !/[0-9]/.test(source[i]!))) j += 1;
      tokens.push({ kind: 'word', start: i, end: j, text: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: 'punct', start: i, end: i + 1, text: ch });
    i += 1;
  }
  return tokens;
}

/** Reads `{ key: 'value', … }` made only of literals. Returns undefined for anything else. */
function readPlainObject(tokens: Token[], open: number): { value: Record<string, unknown>; close: number } | undefined {
  const value: Record<string, unknown> = {};
  let i = open + 1;
  for (;;) {
    const key = tokens[i];
    if (!key) return undefined;
    if (key.kind === 'punct' && key.text === '}') return { value, close: i };
    const name = key.kind === 'word' ? key.text : key.kind === 'string' ? key.value : undefined;
    const colon = tokens[i + 1];
    if (name === undefined || colon?.kind !== 'punct' || colon.text !== ':') return undefined;
    const item = tokens[i + 2];
    if (!item) return undefined;
    let next = i + 3;
    if (item.kind === 'string') value[name] = item.value;
    else if (item.kind === 'word' && (item.text === 'true' || item.text === 'false')) value[name] = item.text === 'true';
    else if (item.kind === 'word' && item.text === 'null') value[name] = null;
    else if (item.kind === 'word' && /^[0-9.]+$/.test(item.text)) value[name] = Number(item.text);
    else if (item.kind === 'punct' && item.text === '{') {
      const nested = readPlainObject(tokens, i + 2);
      if (!nested) return undefined;
      value[name] = nested.value;
      next = nested.close + 1;
    } else return undefined;
    const after = tokens[next];
    if (after?.kind === 'punct' && after.text === ',') i = next + 1;
    else if (after?.kind === 'punct' && after.text === '}') return { value, close: next };
    else return undefined;
  }
}

/** A place in the source where a call's first argument is a string: possibly a step. */
export interface StepSite {
  file: string;
  line: number;
  /** The step's intent, when it is a plain literal; otherwise the fixed parts of the template. */
  intent: { literal: string } | { parts: string[] };
  /** The second argument, when it is a selector string or a descriptor written as a literal. */
  target: { value: AuthoredTarget; start: number; end: number } | null;
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Every call in the file whose first argument is a string or template: `anything('…', <target>, …)`. */
export function findStepSites(file: string, source: string): StepSite[] {
  const tokens = tokenize(source);
  const sites: StepSite[] = [];
  for (let i = 1; i < tokens.length - 1; i++) {
    const first = tokens[i]!;
    const before = tokens[i - 1]!;
    const after = tokens[i + 1]!;
    if (first.kind !== 'string' && first.kind !== 'template') continue;
    if (before.kind !== 'punct' || before.text !== '(' || after.kind !== 'punct' || after.text !== ',') continue;
    const second = tokens[i + 2];
    let target: StepSite['target'] = null;
    if (second?.kind === 'string') {
      if (second.value !== '') target = { value: second.value, start: second.start, end: second.end };
    } else if (second?.kind === 'punct' && second.text === '{') {
      const object = readPlainObject(tokens, i + 2);
      const parsed = object ? AuthoredTarget.safeParse(object.value) : null;
      if (object && parsed?.success) target = { value: parsed.data, start: second.start, end: tokens[object.close]!.end };
    }
    sites.push({ file, line: lineOf(source, first.start), intent: first.kind === 'string' ? { literal: first.value } : { parts: first.parts }, target });
  }
  return sites;
}

// ---------------------------------------------------------------- planning

export interface PromotionEdit {
  file: string;
  line: number;
  start: number;
  end: number;
  /** The new source text for the selector. */
  replacement: string;
  locator: LocatorDescriptor;
  /** Every cache entry this edit settles. */
  sources: Array<{ cacheFile: string; workflow: string; key: string }>;
  notes: string[];
}

export type ManualReason = 'not-found' | 'built-from-variables' | 'selector-not-literal' | 'selector-differs' | 'conflict' | 'occurrences-differ' | 'opens-menu-first' | 'fragile' | 'extraction';

export interface ManualItem {
  cacheFile: string;
  workflow: string;
  key: string;
  intent: string;
  reason: ManualReason;
  detail: string;
  /** The healed locator, as code to paste. */
  suggestion: string;
  where: Array<{ file: string; line: number }>;
}

export interface PromotionPlan {
  /** Heals found in the cache files. */
  heals: number;
  edits: PromotionEdit[];
  manual: ManualItem[];
}

export interface SourceFile {
  file: string;
  text: string;
}

export interface CacheInput {
  file: string;
  data: CacheFile;
}

const same = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b);

function templateMatches(parts: string[], text: string): boolean {
  const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('[\\s\\S]+?')}$`).test(text);
}

/** The key without its occurrence suffix: `next-page#3` → `next-page`. */
const baseKey = (key: string): string => key.replace(/#\d+$/, '');

/**
 * Decides, for every heal in the given cache files, whether the source can be edited
 * safely. A heal is promoted only when a call in the source carries the same intent
 * and the same written selector, both as plain literals.
 */
export function planPromotion(sources: SourceFile[], caches: CacheInput[], options: { includeFragile?: boolean } = {}): PromotionPlan {
  const sites = sources.flatMap((source) => findStepSites(source.file, source.text));
  const manual: ManualItem[] = [];
  const proposals = new Map<string, { site: StepSite; items: Array<{ cacheFile: string; workflow: string; key: string; locator: LocatorDescriptor; intent: string }> }>();
  let heals = 0;

  for (const cache of caches) {
    for (const [key, entry] of Object.entries(cache.data.steps)) {
      if (!entry.heal) continue;
      heals += 1;
      const suggestion = locatorAsCode(entry.heal.locator).descriptor;
      const add = (reason: ManualReason, detail: string, where: StepSite[] = []) =>
        manual.push({ cacheFile: cache.file, workflow: cache.data.workflow, key, intent: entry.intent, reason, detail, suggestion, where: where.map((site) => ({ file: site.file, line: site.line })) });

      if (entry.scope !== undefined || entry.action === 'extract') {
        add('extraction', 'This is part of an extraction (a list or one of its fields). Edit the matching "rows" or "fields" entry of the extract step by hand.');
        continue;
      }
      if (entry.heal.reveal && entry.heal.reveal.length > 0) {
        add('opens-menu-first', `The target is inside a menu: the heal first clicks ${entry.heal.reveal.map((item) => describeLocator(item)).join(', then ')}. That needs an extra step in the script.`);
        continue;
      }
      if (entry.heal.fragile && !options.includeFragile) {
        add('fragile', 'The healed locator is positional and marked fragile. Pass --include-fragile to promote it anyway.');
        continue;
      }
      const literal = sites.filter((site) => 'literal' in site.intent && site.intent.literal === entry.intent);
      if (literal.length === 0) {
        const dynamic = sites.filter((site) => 'parts' in site.intent && templateMatches(site.intent.parts, entry.intent));
        if (dynamic.length > 0) add('built-from-variables', "The step's text is built from variables, so the healed locator would hard-code one value into the script.", dynamic);
        else add('not-found', `No step with the text "${entry.intent}" was found in the given files.`);
        continue;
      }
      const matching = literal.filter((site) => site.target !== null && entry.authored !== null && same(site.target.value, entry.authored));
      if (matching.length === 0) {
        if (literal.some((site) => site.target === null)) add('selector-not-literal', "The step's selector is not written as a plain string or descriptor here, so it cannot be replaced safely.", literal);
        else add('selector-differs', `The script's selector is no longer the one this heal replaced (${entry.authored === null ? 'none' : describeLocator(entry.authored)}). Run the script again before promoting.`, literal);
        continue;
      }
      // The same step at another occurrence still runs on the written selector.
      const siblings = Object.entries(cache.data.steps).filter(([other, item]) => other !== key && baseKey(other) === baseKey(key) && item.intent === entry.intent && same(item.authored, entry.authored));
      const unhealed = siblings.filter(([, item]) => item.heal === null);
      if (unhealed.length > 0) {
        add('occurrences-differ', `The step runs more than once, and the written selector still works for ${unhealed.map(([other]) => other).join(', ')}. Replacing it would change those too.`, matching);
        continue;
      }
      for (const site of matching) {
        const id = `${site.file}\n${site.target!.start}`;
        const slot = proposals.get(id) ?? { site, items: [] };
        slot.items.push({ cacheFile: cache.file, workflow: cache.data.workflow, key, locator: entry.heal.locator, intent: entry.intent });
        proposals.set(id, slot);
      }
    }
  }

  const edits: PromotionEdit[] = [];
  for (const { site, items } of proposals.values()) {
    const distinct = new Set(items.map((item) => stableStringify(item.locator)));
    if (distinct.size > 1) {
      for (const item of items) {
        manual.push({
          cacheFile: item.cacheFile,
          workflow: item.workflow,
          key: item.key,
          intent: item.intent,
          reason: 'conflict',
          detail: `Different heals point at this one line: ${[...new Set(items.map((other) => `${other.workflow} › ${other.key} → ${describeLocator(other.locator)}`))].join('; ')}.`,
          suggestion: locatorAsCode(item.locator).descriptor,
          where: [{ file: site.file, line: site.line }],
        });
      }
      continue;
    }
    const first = items[0]!;
    const notes: string[] = [];
    // Another workflow runs the same line and has no heal for it.
    for (const cache of caches) {
      if (items.some((item) => item.cacheFile === cache.file)) continue;
      const other = Object.entries(cache.data.steps).find(([, entry]) => entry.intent === first.intent && entry.heal === null && same(entry.authored, site.target!.value));
      if (other) notes.push(`workflow "${cache.data.workflow}" runs this step too and has no heal for it: check that it still passes`);
    }
    edits.push({
      file: site.file,
      line: site.line,
      start: site.target!.start,
      end: site.target!.end,
      replacement: locatorAsCode(first.locator).descriptor,
      locator: first.locator,
      sources: items.map((item) => ({ cacheFile: item.cacheFile, workflow: item.workflow, key: item.key })),
      notes,
    });
  }
  edits.sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start);
  return { heals, edits, manual };
}

// ---------------------------------------------------------------- applying

export function applyEdits(text: string, edits: Array<{ start: number; end: number; replacement: string }>): string {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  return out;
}

/** A unified diff of the edits to one file, with a little context around each. */
export function unifiedDiff(label: string, text: string, edits: Array<{ start: number; end: number; replacement: string }>, context = 2): string {
  if (edits.length === 0) return '';
  const lines = text.split('\n');
  const starts: number[] = [0];
  for (const line of lines) starts.push(starts[starts.length - 1]! + line.length + 1);
  const lineAt = (offset: number): number => {
    let low = 0;
    let high = lines.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  // Changed regions, as inclusive line ranges of the old text.
  const regions: Array<{ from: number; to: number; edits: typeof edits }> = [];
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    const from = lineAt(edit.start);
    const to = lineAt(Math.max(edit.start, edit.end - 1));
    const last = regions[regions.length - 1];
    if (last && from <= last.to) {
      last.to = Math.max(last.to, to);
      last.edits.push(edit);
    } else regions.push({ from, to, edits: [edit] });
  }
  const out = [`--- a/${label}`, `+++ b/${label}`];
  let shift = 0;
  let index = 0;
  while (index < regions.length) {
    // Regions whose context would touch are shown as one hunk.
    let last = index;
    while (last + 1 < regions.length && regions[last + 1]!.from - regions[last]!.to <= context * 2) last += 1;
    const from = Math.max(0, regions[index]!.from - context);
    const to = Math.min(lines.length - 1, regions[last]!.to + context);
    const body: string[] = [];
    let removed = 0;
    let added = 0;
    let cursor = from;
    for (let r = index; r <= last; r++) {
      const region = regions[r]!;
      for (; cursor < region.from; cursor++) body.push(` ${lines[cursor]}`);
      const oldText = lines.slice(region.from, region.to + 1).join('\n');
      const base = starts[region.from]!;
      const newText = applyEdits(
        oldText,
        region.edits.map((edit) => ({ start: edit.start - base, end: edit.end - base, replacement: edit.replacement })),
      );
      for (const line of oldText.split('\n')) body.push(`-${line}`);
      for (const line of newText.split('\n')) body.push(`+${line}`);
      removed += region.to - region.from + 1;
      added += newText.split('\n').length;
      cursor = region.to + 1;
    }
    for (; cursor <= to; cursor++) body.push(` ${lines[cursor]}`);
    const unchanged = to - from + 1 - removed;
    out.push(`@@ -${from + 1},${unchanged + removed} +${from + 1 + shift},${unchanged + added} @@`, ...body);
    shift += added - removed;
    index = last + 1;
  }
  return out.join('\n');
}

function writeAtomic(file: string, content: string): void {
  const temp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
  writeFileSync(temp, content);
  renameSync(temp, file);
}

// ---------------------------------------------------------------- files

const SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx']);
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);

/** Source files under the given files and directories. Dependencies, build output and hidden folders are skipped. */
export function collectSourceFiles(paths: string[]): string[] {
  const out = new Set<string>();
  const visit = (path: string, top: boolean): void => {
    let stat;
    try {
      stat = statSync(path);
    } catch {
      if (top) throw new Error(`No such file or directory: ${path}`);
      return;
    }
    if (stat.isDirectory()) {
      const name = basename(path);
      if (!top && (SKIPPED_DIRS.has(name) || name.startsWith('.'))) return;
      for (const child of readdirSync(path)) visit(join(path, child), false);
    } else if (stat.isFile() && (top || (SOURCE_EXTENSIONS.has(extname(path)) && !path.endsWith('.d.ts')))) out.add(resolve(path));
  };
  for (const path of paths) visit(resolve(path), true);
  return [...out].sort();
}

/** Reads cache files. Files that are not a selector cache are skipped. */
export function readCacheFiles(paths: string[]): CacheInput[] {
  const out: CacheInput[] = [];
  for (const path of paths) {
    const stat = existsSync(path) ? statSync(path) : null;
    const files = stat?.isDirectory() ? readdirSync(path).filter((name) => name.endsWith('.json')).map((name) => join(path, name)) : stat ? [path] : [];
    for (const file of files) {
      try {
        const parsed = CacheFile.safeParse(JSON.parse(readFileSync(file, 'utf8')));
        if (parsed.success) out.push({ file: resolve(file), data: parsed.data });
      } catch {
        // Not a cache file.
      }
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

export interface PromoteOptions {
  cwd: string;
  /** Script files or directories to look in. */
  sources: string[];
  /** Cache files or directories. */
  caches: string[];
  includeFragile?: boolean;
  /** Apply the edits. Without it nothing is changed. */
  write?: boolean;
}

export interface PromoteResult {
  plan: PromotionPlan;
  /** One unified diff per changed file, with paths relative to `cwd`. */
  diff: string;
  files: string[];
  written: boolean;
}

/** Plans a promotion and, with `write`, edits the source files and clears the promoted heals from the cache. */
export function promote(options: PromoteOptions): PromoteResult {
  const files = collectSourceFiles(options.sources.map((path) => resolve(options.cwd, path)));
  const sources = files.map((file) => ({ file, text: readFileSync(file, 'utf8') }));
  const caches = readCacheFiles(options.caches.map((path) => resolve(options.cwd, path)));
  const plan = planPromotion(sources, caches, { includeFragile: options.includeFragile });
  const label = (file: string) => relative(options.cwd, file).split('\\').join('/');
  const changed = [...new Set(plan.edits.map((edit) => edit.file))];
  const diff = changed.map((file) => unifiedDiff(label(file), sources.find((source) => source.file === file)!.text, plan.edits.filter((edit) => edit.file === file))).join('\n');
  if (!options.write || plan.edits.length === 0) return { plan, diff, files: changed.map(label), written: false };

  for (const file of changed) {
    const source = sources.find((item) => item.file === file)!;
    writeAtomic(file, applyEdits(source.text, plan.edits.filter((edit) => edit.file === file)));
  }
  // The script now carries the locator, so the heal has done its job. The entry stays, with a note of where it went.
  const at = new Date().toISOString();
  for (const cache of caches) {
    let touched = false;
    for (const edit of plan.edits) {
      for (const source of edit.sources) {
        if (source.cacheFile !== cache.file) continue;
        const entry = cache.data.steps[source.key];
        if (!entry?.heal) continue;
        entry.history.push({ at, event: 'promoted', from: entry.authored === null ? null : describeLocator(entry.authored), to: entry.heal.locator, model: null, costUsd: null, note: `${label(edit.file)}:${edit.line}` });
        entry.authored = entry.heal.locator;
        entry.heal = null;
        touched = true;
      }
    }
    if (touched) writeAtomic(cache.file, stableStringify(cache.data));
  }
  return { plan, diff, files: changed.map(label), written: true };
}

const REASON_TEXT: Record<ManualReason, string> = {
  'not-found': 'step not found',
  'built-from-variables': 'step text is built from variables',
  'selector-not-literal': 'selector is not a literal',
  'selector-differs': 'script changed since the heal',
  conflict: 'conflicting heals',
  'occurrences-differ': 'only some occurrences were healed',
  'opens-menu-first': 'needs an extra step',
  fragile: 'fragile locator',
  extraction: 'extraction step',
};

/** The result as text for a terminal. */
export function describePromotion(result: PromoteResult, options: { cwd: string; color?: boolean } = { cwd: process.cwd() }): string {
  const { plan } = result;
  const label = (file: string) => relative(options.cwd, file).split('\\').join('/');
  const paint = (code: number, text: string) => (options.color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const out: string[] = [];
  if (plan.heals === 0) return 'The cache holds no heals: there is nothing to promote.';
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  out.push(`${count(plan.heals, 'heal')} in the cache: ${plan.edits.length} can move into the source${plan.manual.length > 0 ? `, ${plan.manual.length} need${plan.manual.length === 1 ? 's' : ''} a manual edit` : ''}.`);
  if (result.diff) {
    out.push('');
    for (const line of result.diff.split('\n')) out.push(line.startsWith('+') && !line.startsWith('+++') ? paint(32, line) : line.startsWith('-') && !line.startsWith('---') ? paint(31, line) : line.startsWith('@@') ? paint(36, line) : line);
  }
  const notes = plan.edits.flatMap((edit) => edit.notes.map((note) => `  ${label(edit.file)}:${edit.line}  ${note}`));
  if (notes.length > 0) out.push('', 'Check:', ...notes);
  if (plan.manual.length > 0) {
    out.push('', 'Left for you:');
    for (const item of plan.manual) {
      out.push(`  ${item.workflow} › ${item.key}  (${REASON_TEXT[item.reason]})`);
      out.push(`    ${item.detail}`);
      if (item.where.length > 0) out.push(`    at ${item.where.map((where) => `${label(where.file)}:${where.line}`).join(', ')}`);
      out.push(`    healed locator: ${item.suggestion}`);
    }
  }
  out.push('');
  if (result.written) out.push(`Edited ${result.files.join(', ')} and cleared ${count(plan.edits.reduce((sum, edit) => sum + edit.sources.length, 0), 'heal')} from the cache. Review the change with your version control before committing.`);
  else if (plan.edits.length > 0) out.push('Nothing was changed. Run again with --write to apply the diff and clear these heals from the cache.');
  else out.push('Nothing to apply.');
  return out.join('\n');
}
