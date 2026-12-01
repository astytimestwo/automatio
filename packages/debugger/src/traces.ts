import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { type EngineEvent, type LocatorDescriptor, describeLocator } from '@selfheal/protocol';

/** Reads a trace's event log. Lines that do not parse (a half-written last line) are skipped. */
export function readTraceEvents(dir: string): EngineEvent[] {
  const file = join(dir, 'events.jsonl');
  if (!existsSync(file)) return [];
  const out: EngineEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as EngineEvent);
    } catch {
      // Skip.
    }
  }
  return out;
}

export function listTraceDirs(roots: string[]): string[] {
  const dirs: Array<{ dir: string; mtime: number }> = [];
  for (const root of roots) {
    let names: string[] = [];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = join(root, name);
      try {
        if (statSync(dir).isDirectory() && existsSync(join(dir, 'events.jsonl'))) dirs.push({ dir, mtime: statSync(join(dir, 'events.jsonl')).mtimeMs });
      } catch {
        // Removed while listing.
      }
    }
  }
  return dirs.sort((a, b) => b.mtime - a.mtime).map((item) => item.dir);
}

export interface RunDigest {
  trace: string;
  dir: string;
  workflow: string;
  status: string;
  startedAt: string | null;
  durationMs: number;
  healing: { enabled: boolean; reason: string | null; model: string | null };
  costUsd: number;
  llmCalls: number;
  summary: string | null;
  error: string | null;
  steps: Array<{ n: number; key: string; action: string; intent: string; selector: string | null; status: string; durationMs: number | null; resolvedBy: string | null; error: string | null }>;
  failures: Array<{ step: string; failure: string; message: string; detectMs: number; healed: boolean; noHealReason: string | null }>;
  heals: Array<{ id: string; step: string; attempt: number; outcome: string; failure: string; authored: string | null; locator: LocatorDescriptor | null; locatorText: string | null; reason: string; confidence: number | null; costUsd: number; modelMs: number; failedChecks: string[]; artifacts: string | null }>;
  gates: Array<{ step: string; reason: string; next: string; attended: boolean }>;
  output: { ok: boolean; rows: number | null; issues: Array<{ path: string; message: string }> } | null;
}

/** A compact, model-friendly account of one run, built from its events. */
export function digestRun(dir: string, events: EngineEvent[] = readTraceEvents(dir)): RunDigest {
  const digest: RunDigest = { trace: basename(dir), dir, workflow: '', status: 'unfinished', startedAt: null, durationMs: 0, healing: { enabled: false, reason: null, model: null }, costUsd: 0, llmCalls: 0, summary: null, error: null, steps: [], failures: [], heals: [], gates: [], output: null };
  const keyOf = (index: number) => digest.steps[index]?.key ?? `step ${index + 1}`;
  for (const event of events) {
    switch (event.type) {
      case 'run.started':
        digest.workflow = event.workflow;
        digest.startedAt = new Date(event.ts).toISOString();
        digest.healing = { enabled: event.healing.enabled, reason: event.healing.reason, model: event.healing.model };
        break;
      case 'step.started':
        digest.steps[event.index] = { n: event.index + 1, key: event.key, action: event.action, intent: event.intent, selector: event.selector, status: 'running', durationMs: null, resolvedBy: null, error: null };
        break;
      case 'step.failure':
        digest.failures.push({ step: keyOf(event.index), failure: event.failure, message: event.message, detectMs: Math.round(event.detectMs), healed: false, noHealReason: event.noHealReason });
        break;
      case 'heal.finished':
        digest.heals.push({
          id: event.healId,
          step: keyOf(event.index),
          attempt: event.attempt,
          outcome: event.outcome,
          failure: event.failure,
          authored: event.authored,
          locator: event.locator,
          locatorText: event.locator ? describeLocator(event.locator) : null,
          reason: event.reason,
          confidence: event.confidence,
          costUsd: event.costUsd,
          modelMs: event.modelMs,
          failedChecks: event.checks.filter((check) => !check.ok).map((check) => `${check.name}${check.detail ? `: ${check.detail}` : ''}`),
          artifacts: event.artifacts,
        });
        break;
      case 'gate':
        digest.gates.push({ step: keyOf(event.index), reason: event.reason, next: event.next, attended: event.attended });
        break;
      case 'step.finished': {
        const step = digest.steps[event.index];
        if (step) Object.assign(step, { status: event.status, durationMs: Math.round(event.durationMs), resolvedBy: event.resolvedBy, error: event.error?.message ?? null });
        if (event.status === 'healed') for (const failure of digest.failures) if (failure.step === event.key) failure.healed = true;
        break;
      }
      case 'output':
        digest.output = { ok: event.ok, rows: Array.isArray(event.data) ? event.data.length : null, issues: event.issues };
        break;
      case 'run.finished':
        digest.status = event.status;
        digest.durationMs = Math.round(event.durationMs);
        digest.costUsd = event.costUsd;
        digest.llmCalls = event.llmCalls;
        digest.summary = event.summary;
        digest.error = event.error;
        break;
      default:
        break;
    }
  }
  digest.steps = digest.steps.filter(Boolean);
  return digest;
}

/** The descriptor as code an author can paste into a script, and as a Playwright expression. */
export function locatorAsCode(locator: LocatorDescriptor): { descriptor: string; playwright: string | null } {
  const quote = (text: string) => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const descriptor = `{ ${Object.entries(locator)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? quote(value) : String(value)}`)
    .join(', ')} }`;
  let playwright: string | null = null;
  switch (locator.by) {
    case 'testid':
      playwright = `page.locator(${quote(`[${locator.attr}="${locator.value}"]`)})`;
      break;
    case 'role': {
      const options = [locator.name !== undefined ? `name: ${quote(locator.name)}` : null, locator.name !== undefined ? `exact: ${locator.exact ?? true}` : null, locator.disabled !== undefined ? `disabled: ${locator.disabled}` : null].filter(Boolean);
      playwright = `page.getByRole(${quote(locator.role)}${options.length > 0 ? `, { ${options.join(', ')} }` : ''})`;
      break;
    }
    case 'label':
      playwright = `page.getByLabel(${quote(locator.text)}, { exact: ${locator.exact ?? true} })`;
      break;
    case 'placeholder':
      playwright = `page.getByPlaceholder(${quote(locator.text)}, { exact: ${locator.exact ?? true} })`;
      break;
    case 'text':
      playwright = `page.getByText(${quote(locator.text)}, { exact: ${locator.exact ?? true} })`;
      break;
    case 'css':
      playwright = `page.locator(${quote(locator.value)})`;
      break;
    default:
      playwright = null;
  }
  return { descriptor, playwright };
}
