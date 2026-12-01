import { z } from 'zod';
import { ActionKind, FailureClass, Usage } from './events.ts';
import { AuthoredTarget, LocatorDescriptor } from './locator.ts';

export const CACHE_FILE_VERSION = 1;

/**
 * A small description of the element a step acted on, recorded on every successful
 * run. It tells the healer what it is looking for if the selector later breaks.
 */
export const Fingerprint = z.object({
  tag: z.string(),
  role: z.string().nullable(),
  /** Accessible name, truncated. */
  name: z.string().nullable(),
  /** Visible text, truncated. */
  text: z.string().nullable(),
  /** A few stable attributes: id, name, type, href, placeholder, test ids. */
  attrs: z.record(z.string(), z.string()),
  /** For a table cell: the header of its column. */
  column: z.string().nullable().optional(),
});
export type Fingerprint = z.infer<typeof Fingerprint>;

export const HealRecord = z.object({
  locator: LocatorDescriptor,
  healedAt: z.string(),
  provider: z.string(),
  model: z.string(),
  costUsd: z.number(),
  usage: Usage,
  failure: FailureClass,
  confidence: z.number().nullable(),
  reason: z.string(),
  /** True for positional or otherwise fragile locators. */
  fragile: z.boolean().optional(),
  /** Controls to click first because the target sits inside a collapsed menu. */
  reveal: z.array(LocatorDescriptor).optional(),
});
export type HealRecord = z.infer<typeof HealRecord>;

export const HistoryItem = z.object({
  at: z.string(),
  event: z.enum(['healed', 'stale-dropped', 'deleted', 'promoted']),
  from: z.string().nullable(),
  to: LocatorDescriptor.nullable(),
  model: z.string().nullable(),
  costUsd: z.number().nullable(),
  note: z.string().optional(),
});
export type HistoryItem = z.infer<typeof HistoryItem>;

export const CacheEntry = z.object({
  action: ActionKind,
  intent: z.string(),
  /** The selector as written in the script. Never rewritten. */
  authored: AuthoredTarget.nullable(),
  /** Key of the list entry this locator is relative to (extraction fields). */
  scope: z.string().optional(),
  fingerprint: Fingerprint.nullable(),
  heal: HealRecord.nullable(),
  history: z.array(HistoryItem),
});
export type CacheEntry = z.infer<typeof CacheEntry>;

export const DismissAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('click'), locator: LocatorDescriptor }),
  z.object({ kind: z.literal('escape') }),
]);
export type DismissAction = z.infer<typeof DismissAction>;

/** A learned way to clear a blocker. Fires only while its trigger element is present. */
export const BlockerHandler = z.object({
  id: z.string(),
  trigger: LocatorDescriptor,
  dismiss: DismissAction,
  description: z.string(),
  learnedAt: z.string(),
  learnedAtStep: z.string(),
  provider: z.string(),
  model: z.string(),
  costUsd: z.number(),
});
export type BlockerHandler = z.infer<typeof BlockerHandler>;

export const CacheFile = z.object({
  version: z.literal(CACHE_FILE_VERSION),
  workflow: z.string(),
  steps: z.record(z.string(), CacheEntry),
  handlers: z.array(BlockerHandler),
});
export type CacheFile = z.infer<typeof CacheFile>;

export function emptyCacheFile(workflow: string): CacheFile {
  return { version: CACHE_FILE_VERSION, workflow, steps: {}, handlers: [] };
}

/**
 * JSON with object keys sorted, so the same content always serialises to the same
 * bytes and a heal shows up as a small, reviewable diff.
 */
export function stableStringify(value: unknown, indent = 2): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input !== null && typeof input === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        const item = (input as Record<string, unknown>)[key];
        if (item !== undefined) out[key] = sort(item);
      }
      return out;
    }
    return input;
  };
  return `${JSON.stringify(sort(value), null, indent)}\n`;
}

/** `Submit order button` → `submit-order-button`. */
export function slugify(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug === '' ? 'step' : slug;
}

/**
 * Stable step key: the slug of the intent, plus `#n` from the second time the same
 * intent appears in a run. Source line numbers are deliberately not part of it.
 */
export function stepKey(intent: string, occurrence: number): string {
  const slug = slugify(intent);
  return occurrence <= 1 ? slug : `${slug}#${occurrence}`;
}

/** Cache file name for a workflow. */
export function cacheFileName(workflow: string): string {
  return `${slugify(workflow)}.json`;
}
