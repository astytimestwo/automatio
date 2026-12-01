import { type AuthoredTarget, type FailureClass, type Fingerprint, type LocatorDescriptor, type ResolvedBy, describeLocator } from '@selfheal/protocol';
import type { z } from 'zod';
import type { Session, StepRuntime } from './engine.ts';
import { ExtractionError, StepError } from './errors.ts';
import { type FieldRead, onElements } from './inpage.ts';
import { pollUntil } from './probe.ts';

/** How to read one field. A plain selector reads the element's text. */
export type FieldSpec =
  | AuthoredTarget
  | {
      selector: AuthoredTarget;
      /** Read this attribute instead of the text. */
      attr?: string;
      /** `number` strips currency symbols and separators. A function gets the raw text. */
      parse?: 'text' | 'number' | ((raw: string) => unknown);
      /** A missing element gives `undefined` instead of failing. */
      optional?: boolean;
      /** Says what the field is, for the healer. Defaults to the schema's own description. */
      description?: string;
    };

export type ExtractSpec =
  | {
      /** Selects the repeated items: one match per row or card. */
      rows: AuthoredTarget;
      /** Selectors inside each item. */
      fields: Record<string, FieldSpec>;
      /** An empty list is a valid result instead of a failure. */
      allowEmpty?: boolean;
    }
  | {
      rows?: undefined;
      /** Page-level selectors: the result is one object. */
      fields: Record<string, FieldSpec>;
    };

interface NormalField {
  name: string;
  selector: AuthoredTarget;
  attr: string | null;
  parse: 'text' | 'number' | ((raw: string) => unknown);
  optional: boolean;
  description: string | null;
}

interface ReadOutcome {
  ok: boolean;
  failure: FailureClass;
  problem: string;
  /** Which target failed: `rows` or a field name. */
  culprit: string | null;
  data: unknown;
  issues: Array<{ path: string; message: string }>;
  rowCount: number;
  columns: Record<string, string | null>;
  firstRowPaths: Record<string, string | null>;
}

export interface ExtractResult {
  data: unknown;
  healed: boolean;
  resolvedBy: ResolvedBy;
  detectMs: number | null;
  recoveryMs: number | null;
}

function normalize(name: string, spec: FieldSpec): NormalField {
  if (typeof spec === 'string' || 'by' in spec) return { name, selector: spec, attr: null, parse: 'text', optional: false, description: null };
  return { name, selector: spec.selector, attr: spec.attr ?? null, parse: spec.parse ?? 'text', optional: spec.optional ?? false, description: spec.description ?? null };
}

/** `$1,240.50` → 1240.5. Returns the raw text when it is not a number, so validation reports it. */
export function parseNumber(raw: string): unknown {
  const cleaned = raw.replace(/[^0-9.,()\-−]/g, '').replace('−', '-');
  if (cleaned === '' || !/\d/.test(cleaned)) return raw;
  const negative = cleaned.startsWith('-') || (cleaned.startsWith('(') && cleaned.endsWith(')'));
  let digits = cleaned.replace(/[()\-]/g, '');
  const lastComma = digits.lastIndexOf(',');
  const lastDot = digits.lastIndexOf('.');
  if (lastComma > lastDot && digits.length - lastComma - 1 !== 3) digits = digits.replace(/\./g, '').replace(',', '.');
  else digits = digits.replace(/,/g, '');
  const value = Number(digits);
  if (!Number.isFinite(value)) return raw;
  return negative ? -value : value;
}

function applyParse(field: NormalField, raw: string): unknown {
  if (typeof field.parse === 'function') return field.parse(raw);
  if (field.parse === 'number') return parseNumber(raw);
  return raw;
}

const keyOf = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Column headers are a free consistency check on table extraction. A field that
 * reads the column headed like a different field is reading the wrong column.
 */
export function headerMismatches(columns: Record<string, string | null>, earlier: Record<string, string | null>): string[] {
  const problems: string[] = [];
  const names = Object.keys(columns);
  for (const name of names) {
    const now = columns[name];
    if (!now) continue;
    const before = earlier[name];
    if (before && keyOf(before) !== keyOf(now)) {
      problems.push(`field "${name}" now reads the column "${now}"; it used to read "${before}"`);
      continue;
    }
    if (keyOf(now) === keyOf(name)) continue;
    const other = names.find((candidate) => candidate !== name && keyOf(candidate) === keyOf(now));
    if (other) problems.push(`field "${name}" reads the column "${now}", which is named like the field "${other}"`);
  }
  return problems;
}

function describeField(schema: z.ZodType, name: string): string | null {
  // Zod 4 keeps `.describe()` text on the schema; look inside array → object → field.
  try {
    const anySchema = schema as unknown as { element?: { shape?: Record<string, { description?: string }> }; shape?: Record<string, { description?: string }>; def?: { element?: unknown } };
    const shape = anySchema.element?.shape ?? anySchema.shape;
    return shape?.[name]?.description ?? null;
  } catch {
    return null;
  }
}

/** Extraction: the same resolution order and the same healing path as any other target. */
export class Extractor {
  private readonly session: Session;

  constructor(session: Session) {
    this.session = session;
  }

  async run(step: StepRuntime, schema: z.ZodType, spec: ExtractSpec): Promise<ExtractResult> {
    const fields = Object.entries(spec.fields).map(([name, fieldSpec]) => normalize(name, fieldSpec));
    if (spec.rows === undefined) return this.runSingle(step, schema, fields);
    return this.runRows(step, schema, spec.rows, fields, spec.allowEmpty === true);
  }

  // ---------------------------------------------------------------- list of items

  private async readRows(schema: z.ZodType, rows: AuthoredTarget, fields: NormalField[], targets: Record<string, AuthoredTarget>, allowEmpty: boolean, earlierColumns: Record<string, string | null>): Promise<ReadOutcome> {
    const driver = this.session.driver;
    const base: ReadOutcome = { ok: false, failure: 'not-found', problem: '', culprit: null, data: null, issues: [], rowCount: 0, columns: {}, firstRowPaths: {} };
    const rowsQuery = driver.query(rows);
    const rowPaths = await rowsQuery.evaluateAll(onElements('paths'), null);
    const count = rowPaths.length;
    if (count === 0) {
      if (allowEmpty) {
        const parsed = schema.safeParse([]);
        if (parsed.success) return { ...base, ok: true, data: parsed.data };
      }
      return { ...base, culprit: 'rows', problem: `no items match ${describeLocator(rows)}` };
    }
    const records: Array<Record<string, unknown>> = rowPaths.map(() => ({}));
    const columns: Record<string, string | null> = {};
    const firstRowPaths: Record<string, string | null> = {};
    for (const field of fields) {
      const target = targets[field.name] ?? field.selector;
      let reads: FieldRead[];
      try {
        reads = await rowsQuery.within(target).evaluateAll(onElements('readFields'), { rowPaths, attr: field.attr });
      } catch (error) {
        return { ...base, rowCount: rowPaths.length, culprit: field.name, problem: `field "${field.name}" could not be read with ${describeLocator(target)}: ${String((error as Error).message).split('\n')[0]}` };
      }
      const perRow = new Map<number, FieldRead[]>();
      for (const read of reads) {
        if (read.row < 0) continue;
        const list = perRow.get(read.row) ?? [];
        list.push(read);
        perRow.set(read.row, list);
      }
      for (let row = 0; row < rowPaths.length; row++) {
        const found = perRow.get(row) ?? [];
        if (found.length === 0) {
          if (field.optional) continue;
          return { ...base, rowCount: rowPaths.length, culprit: field.name, problem: `field "${field.name}": ${describeLocator(target)} matches nothing in item ${row + 1} of ${rowPaths.length}` };
        }
        if (found.length > 1) {
          return { ...base, failure: 'ambiguous', rowCount: rowPaths.length, culprit: field.name, problem: `field "${field.name}": ${describeLocator(target)} matches ${found.length} elements in item ${row + 1}` };
        }
        const read = found[0]!;
        records[row]![field.name] = applyParse(field, read.value);
        if (row === 0) {
          columns[field.name] = read.column;
          firstRowPaths[field.name] = read.path;
        }
      }
    }
    const parsed = schema.safeParse(records);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
      const first = issues[0];
      return { ...base, failure: 'invalid-data', rowCount: rowPaths.length, culprit: first ? (first.path.split('.')[1] ?? null) : null, issues, columns, firstRowPaths, problem: `the data does not validate: ${issues.slice(0, 4).map((issue) => `${issue.path}: ${issue.message}`).join('; ')}` };
    }
    const mismatches = headerMismatches(columns, earlierColumns);
    if (mismatches.length > 0) {
      return { ...base, failure: 'invalid-data', rowCount: rowPaths.length, columns, firstRowPaths, culprit: null, problem: mismatches.join('; '), issues: mismatches.map((message) => ({ path: '', message })) };
    }
    return { ...base, ok: true, data: parsed.data, rowCount: rowPaths.length, columns, firstRowPaths };
  }

  private async runRows(step: StepRuntime, schema: z.ZodType, rowsAuthored: AuthoredTarget, fields: NormalField[], allowEmpty: boolean): Promise<ExtractResult> {
    const session = this.session;
    const cache = session.cache;
    const fieldKey = (name: string) => `${step.key}.${name}`;
    const seedRows = { action: 'extract' as const, intent: step.intent, authored: rowsAuthored };
    const seedField = (field: NormalField) => ({ action: 'extract' as const, intent: `${step.intent}: ${field.name}`, authored: field.selector, scope: step.key });

    const cachedRows = cache.resolution(step.key, rowsAuthored).cached;
    const authoredTargets: Record<string, AuthoredTarget> = {};
    const cachedTargets: Record<string, AuthoredTarget> = {};
    const earlierColumns: Record<string, string | null> = {};
    let anyCached = cachedRows !== null;
    for (const field of fields) {
      authoredTargets[field.name] = field.selector;
      const heal = cache.resolution(fieldKey(field.name), field.selector).cached;
      cachedTargets[field.name] = heal ? heal.locator : field.selector;
      if (heal) anyCached = true;
      earlierColumns[field.name] = cache.get(fieldKey(field.name))?.fingerprint?.column ?? null;
    }

    // Resolution order: cached heals first, then the authored selectors.
    const plans: Array<{ source: 'cache' | 'authored'; rows: AuthoredTarget; targets: Record<string, AuthoredTarget> }> = [];
    if (anyCached) plans.push({ source: 'cache', rows: cachedRows ? cachedRows.locator : rowsAuthored, targets: cachedTargets });
    plans.push({ source: 'authored', rows: rowsAuthored, targets: authoredTargets });

    let last: ReadOutcome | null = null;
    let usedPlan: (typeof plans)[number] | null = null;
    const look = async () => {
      for (const plan of plans) {
        // A cached plan was validated against column headers when it was healed; an authored one is checked against what was seen before.
        const outcome = await this.readRows(schema, plan.rows, fields, plan.targets, allowEmpty, plan.source === 'cache' ? {} : earlierColumns);
        if (outcome.ok) {
          usedPlan = plan;
          return { done: true, value: outcome };
        }
        if (!last || plan.source === 'authored') last = outcome;
      }
      // Wrong data does not become right by waiting; missing elements might still be loading.
      const waitWorthwhile = last !== null && last.failure !== 'invalid-data' && last.failure !== 'ambiguous';
      return { done: !waitWorthwhile && !session.busy.isBusy(), value: last! };
    };
    const first = await pollUntil(look, { quietMs: session.options.timeouts.detectMs, maxMs: session.options.timeouts.detectMaxMs }, session.busy, () => session.isAborted());
    const outcome = first.value;

    const remember = (result: ReadOutcome, rows: AuthoredTarget) => {
      void rows;
      for (const field of fields) {
        const column = result.columns[field.name] ?? null;
        const fingerprint: Fingerprint = { tag: column ? 'td' : '', role: null, name: null, text: null, attrs: {}, column };
        if (column) cache.recordFingerprint(fieldKey(field.name), seedField(field), fingerprint);
      }
    };

    if (outcome.ok) {
      const plan = usedPlan as (typeof plans)[number] | null;
      if (plan?.source === 'authored' && anyCached) {
        // The cached heals stopped working and the authored selectors work again.
        for (const key of [step.key, ...fields.map((field) => fieldKey(field.name))]) {
          const dropped = cache.dropStaleHeal(key, 'the authored selector works again');
          if (dropped) session.bus.emit({ type: 'cache', workflow: cache.workflow, file: cache.file, key, change: 'stale-dropped', locator: dropped });
        }
        cache.flush();
      }
      remember(outcome, plan?.rows ?? rowsAuthored);
      return { data: outcome.data, healed: false, resolvedBy: plan?.source === 'cache' ? 'cache' : 'authored', detectMs: null, recoveryMs: null };
    }

    // ---- failure
    const detectMs = Date.now() - step.startedAt;
    step.tried.push({ source: 'authored', selector: describeLocator(rowsAuthored), result: `${outcome.failure} (${outcome.problem})` });
    const healer = session.healerOrNull;
    let noHealReason: string | null = null;
    if (!healer) noHealReason = session.healUnavailableReason ?? 'healing is unavailable';
    else if (step.options.heal === false) noHealReason = 'healing is turned off for this step';
    else noHealReason = session.ledger.admitHeal();
    session.bus.emit({ type: 'step.failure', index: step.index, failure: outcome.failure, detectMs, message: outcome.problem, willHeal: noHealReason === null, noHealReason });

    if (noHealReason === null && healer) {
      session.emitTarget(step.index, 'expected', 'healing', null, step.intent);
      const culpritTarget = outcome.culprit && outcome.culprit !== 'rows' ? authoredTargets[outcome.culprit] : rowsAuthored;
      const healed = await healer.healExtract({
        index: step.index,
        key: step.key,
        intent: step.intent,
        rowsAuthored,
        failedSelector: culpritTarget ? describeLocator(culpritTarget) : describeLocator(rowsAuthored),
        failure: outcome.failure,
        failureDetail: outcome.problem,
        fields: fields.map((field) => ({ name: field.name, description: field.description ?? describeField(schema, field.name), hint: earlierColumns[field.name] ?? null, existing: field.selector })),
        rowsFingerprint: cache.get(step.key)?.fingerprint ?? null,
        tryRead: async (rows, targets) => {
          const result = await this.readRows(schema, rows, fields, targets, allowEmpty, {});
          if (result.ok) last = result;
          return { ok: result.ok, problem: result.problem, firstRowPaths: result.firstRowPaths, rowCount: result.rowCount };
        },
      });
      step.llmCalls += healed.llmCalls;
      step.costUsd = Math.round((step.costUsd + healed.costUsd) * 1e7) / 1e7;
      step.heals.push(...healed.log);
      session.emitCost();
      const finalRead = last as ReadOutcome | null;
      if (healed.ok && finalRead?.ok && healed.record) {
        const record = healed.record;
        const shown = healed.rows ?? Object.values(healed.fields)[0] ?? null;
        const approved = shown === null ? true : await session.approveHeal({ stepKey: step.key, intent: step.intent, action: 'extract', authored: describeLocator(rowsAuthored), locator: shown, fragile: healed.fragile, reason: record.reason, confidence: record.confidence, costUsd: record.costUsd, provider: record.provider, model: record.model });
        if (!approved) {
          session.log('info', 'The approveHeal hook declined: the repaired extraction is used for this run only.', step.index);
          return { data: finalRead.data, healed: true, resolvedBy: 'heal', detectMs, recoveryMs: Date.now() - step.startedAt - detectMs };
        }
        const base = { healedAt: new Date().toISOString(), provider: record.provider, model: record.model, usage: record.usage, failure: outcome.failure, confidence: record.confidence, reason: record.reason, ...(healed.fragile ? { fragile: true } : {}) };
        let costLeft = record.costUsd;
        const save = (key: string, seed: Parameters<typeof cache.recordHeal>[1], locator: LocatorDescriptor, column: string | null) => {
          cache.recordHeal(key, seed, { ...base, locator, costUsd: costLeft }, column ? { tag: 'td', role: null, name: null, text: null, attrs: {}, column } : null);
          costLeft = 0; // the call's cost is recorded once, on the first entry it produced
          session.bus.emit({ type: 'cache', workflow: cache.workflow, file: cache.file, key, change: 'healed', locator });
        };
        if (healed.rows) save(step.key, seedRows, healed.rows, null);
        for (const field of fields) {
          const locator = healed.fields[field.name];
          if (locator) save(fieldKey(field.name), seedField(field), locator, finalRead.columns[field.name] ?? null);
        }
        remember(finalRead, healed.rows ?? rowsAuthored);
        cache.flush();
        const recoveryMs = Date.now() - step.startedAt - detectMs;
        return { data: finalRead.data, healed: true, resolvedBy: 'heal', detectMs, recoveryMs };
      }
      noHealReason = null;
    }

    const diagnostics = session.diagnostics(step, noHealReason);
    if (outcome.failure === 'invalid-data') {
      session.bus.emit({ type: 'output', index: step.index, ok: false, data: null, issues: outcome.issues });
      throw new ExtractionError(`Extraction failed: ${outcome.problem}`, outcome.issues, diagnostics);
    }
    throw new StepError(`Extraction failed: ${outcome.failure} (${outcome.problem})`, outcome.failure, diagnostics);
  }

  // ---------------------------------------------------------------- one object

  private async runSingle(step: StepRuntime, schema: z.ZodType, fields: NormalField[]): Promise<ExtractResult> {
    const session = this.session;
    const record: Record<string, unknown> = {};
    let healed = false;
    let usedCache = false;
    const started = Date.now();
    let detectMs: number | null = null;
    for (const field of fields) {
      const key = `${step.key}.${field.name}`;
      const sub: StepRuntime = { ...step, key, intent: `${step.intent}: ${field.name}`, action: 'extract', authored: field.selector, spec: null, options: { ...step.options, expect: undefined }, tried: step.tried, heals: step.heals };
      const cached = session.cache.resolution(key, field.selector).cached;
      const candidates = [...(cached ? [{ source: 'cache' as const, target: cached.locator as AuthoredTarget, reveal: [] }] : []), { source: 'authored' as const, target: field.selector, reveal: [] }];
      let outcome = await session.attempt(sub, candidates, { quietMs: session.options.timeouts.detectMs, maxMs: session.options.timeouts.detectMaxMs });
      if (!outcome.ok) {
        if (field.optional && outcome.failure === 'not-found') continue;
        detectMs ??= Date.now() - started;
        const healer = session.healerOrNull;
        const reason = !healer ? (session.healUnavailableReason ?? 'healing is unavailable') : step.options.heal === false ? 'healing is turned off for this step' : session.ledger.admitHeal();
        session.bus.emit({ type: 'step.failure', index: step.index, failure: outcome.failure, detectMs, message: `field "${field.name}": ${outcome.message}`, willHeal: reason === null, noHealReason: reason });
        if (reason !== null || !healer) {
          throw new StepError(`Extraction failed: field "${field.name}": ${outcome.failure} (${outcome.message})`, outcome.failure, session.diagnostics(step, reason));
        }
        const result = await healer.healStep({
          index: step.index,
          key,
          intent: sub.intent,
          action: 'extract',
          authored: field.selector,
          failedSelector: describeLocator(field.selector),
          failure: outcome.failure,
          failureDetail: outcome.message,
          cover: null,
          matches: outcome.matches,
          fingerprint: session.cache.get(key)?.fingerprint ?? null,
          expectedRect: null,
          expectation: [],
          expectUrl: null,
          retryExisting: () => session.attempt(sub, candidates, { quietMs: 600, maxMs: 2500 }),
          existingMatches: () => session.anyMatches(candidates),
          coverOf: async () => null,
          hasActed: () => false,
          actedOn: () => false,
          tryLocator: (locator) => session.attempt(sub, [{ source: 'heal', target: locator, reveal: [] }], { quietMs: 800, maxMs: 3000 }),
          seed: { action: 'extract', intent: sub.intent, authored: field.selector },
        });
        step.llmCalls += result.llmCalls;
        step.costUsd = Math.round((step.costUsd + result.costUsd) * 1e7) / 1e7;
        step.heals.push(...result.log);
        session.emitCost();
        if (!result.success) throw new StepError(`Extraction failed: field "${field.name}": ${outcome.failure} (${outcome.message})`, outcome.failure, session.diagnostics(step, null));
        outcome = result.success;
        healed = true;
      }
      if (outcome.ok && outcome.candidate) {
        if (outcome.candidate.source === 'cache') usedCache = true;
        const reads = await session.driver.query(outcome.candidate.target).evaluateAll(onElements('readFields'), { rowPaths: [], attr: field.attr });
        record[field.name] = applyParse(field, reads[0]?.value ?? '');
      }
    }
    const parsed = schema.safeParse(record);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
      session.bus.emit({ type: 'output', index: step.index, ok: false, data: null, issues });
      throw new ExtractionError('Extraction failed: the data does not validate', issues, session.diagnostics(step, null));
    }
    return { data: parsed.data, healed, resolvedBy: healed ? 'heal' : usedCache ? 'cache' : 'authored', detectMs, recoveryMs: healed && detectMs !== null ? Date.now() - started - detectMs : null };
  }
}
