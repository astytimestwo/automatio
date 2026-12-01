import type { ActionKind, FailureClass, Fingerprint, Usage } from '@selfheal/protocol';
import { z } from 'zod';

/**
 * What the model may say about a single target. It points at numbered elements; it
 * never writes a selector, a URL or text to type, and it has no say on risk.
 */
export const TargetAnswer = z.strictObject({
  outcome: z
    .enum(['target', 'blocked', 'hidden', 'absent', 'unsure'])
    .describe('target: the element is in the list. blocked: something covers it or blocks the page. hidden: it is inside a collapsed menu. absent: nothing on the page does this job. unsure: cannot decide.'),
  target_ref: z.number().int().nullable().describe('Number of the element to act on, or null.'),
  blocker_ref: z.number().int().nullable().describe('Number of the dialog, banner or widget that is in the way, or null.'),
  dismiss_action: z.enum(['click', 'escape']).nullable().describe('How to dismiss the blocker: click dismiss_ref, or press Escape. Null when nothing is in the way.'),
  dismiss_ref: z.number().int().nullable().describe('Number of the control to click to dismiss the blocker, or null.'),
  reveal_ref: z.number().int().nullable().describe('For outcome "hidden": number of the menu or disclosure control that reveals the target. Otherwise null.'),
  confidence: z.number().min(0).max(1).describe('How sure you are, from 0 to 1.'),
  reason: z.string().describe('One short sentence explaining the choice.'),
});
export type TargetAnswer = z.infer<typeof TargetAnswer>;

/** What the model may say about a list extraction: one example item and where each field is inside it. */
export const ExtractAnswer = z.strictObject({
  outcome: z.enum(['found', 'absent', 'unsure']).describe('found: the repeated items are in the list. absent: the data is not on the page. unsure: cannot decide.'),
  item_ref: z.number().int().nullable().describe('Number of the FIRST repeated item (one row or card), or null.'),
  fields: z
    .array(z.strictObject({ name: z.string().describe('Field name, exactly as given.'), ref: z.number().int().nullable().describe('Number of the element inside that first item that holds this field, or null.') }))
    .describe('One entry per requested field.'),
  confidence: z.number().min(0).max(1),
  reason: z.string().describe('One short sentence explaining the choice.'),
});
export type ExtractAnswer = z.infer<typeof ExtractAnswer>;

export interface ExtractFieldSpec {
  name: string;
  description: string | null;
  /** What this field's column or label was called in an earlier run, when known. */
  hint: string | null;
}

export interface HealScreenshot {
  mime: 'image/jpeg';
  data: Uint8Array;
  width: number;
  height: number;
}

/** Everything a provider receives. This is exactly what leaves the machine, plus the fixed prompt. */
export interface HealRequest {
  mode: 'target' | 'extract';
  stepKey: string;
  attempt: number;
  intent: string;
  action: ActionKind;
  /** The selector that failed, as written in the script or cache. */
  authored: string | null;
  failure: FailureClass;
  failureDetail: string;
  /** What the step acted on in an earlier successful run. */
  fingerprint: Fingerprint | null;
  url: string;
  title: string;
  /** The pruned accessibility tree, one element per line, with `[n]` refs. */
  tree: string;
  /** Every ref that appears in `tree`. An answer may only use these. */
  refs: number[];
  screenshot: HealScreenshot | null;
  /** Set on a second attempt: the earlier answer and why it did not survive validation. */
  previous: { answer: unknown; problem: string } | null;
  /** Fields to locate, for `extract`. */
  fields: ExtractFieldSpec[];
}

export interface HealResult<A = TargetAnswer | ExtractAnswer> {
  answer: A;
  usage: Usage;
  latencyMs: number;
  provider: string;
  model: string;
  /** The model's raw text, for the trace. */
  raw: string;
}

/**
 * The provider-neutral healer interface: heal context in, validated answer with
 * token usage and latency out. The engine knows nothing else about the model.
 */
export interface HealProvider {
  readonly name: string;
  readonly model: string;
  /**
   * `none` for providers that cannot report token usage. Their cost is shown as $0,
   * no price entry is needed, and the spend cap cannot apply to them.
   */
  readonly costReporting?: 'usage' | 'none';
  /** Tokens one screenshot of this size costs, for the budget estimate. */
  imageTokens?(width: number, height: number): number;
  heal(request: HealRequest, options: { timeoutMs: number }): Promise<HealResult>;
}

export class ProviderError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = retryable;
  }
}

export interface AnswerProblem {
  field: string;
  message: string;
}

/**
 * Checks an answer against the refs that were actually sent. The schema already
 * limits what the model can express; this rejects refs it made up and answers that
 * contradict themselves.
 */
export function checkTargetAnswer(answer: TargetAnswer, refs: readonly number[]): AnswerProblem[] {
  const valid = new Set(refs);
  const problems: AnswerProblem[] = [];
  const checkRef = (field: 'target_ref' | 'blocker_ref' | 'dismiss_ref' | 'reveal_ref') => {
    const value = answer[field];
    if (value !== null && !valid.has(value)) problems.push({ field, message: `${value} is not one of the numbered elements` });
  };
  checkRef('target_ref');
  checkRef('blocker_ref');
  checkRef('dismiss_ref');
  checkRef('reveal_ref');
  if (answer.outcome === 'target' && answer.target_ref === null) problems.push({ field: 'target_ref', message: 'outcome "target" needs target_ref' });
  if (answer.outcome === 'blocked') {
    if (answer.dismiss_action === null) problems.push({ field: 'dismiss_action', message: 'outcome "blocked" needs dismiss_action' });
    if (answer.dismiss_action === 'click' && answer.dismiss_ref === null) problems.push({ field: 'dismiss_ref', message: 'dismiss_action "click" needs dismiss_ref' });
    if (answer.dismiss_ref !== null && answer.dismiss_ref === answer.target_ref) problems.push({ field: 'dismiss_ref', message: 'the dismiss control cannot be the target itself' });
  }
  if (answer.outcome === 'hidden' && answer.reveal_ref === null) problems.push({ field: 'reveal_ref', message: 'outcome "hidden" needs reveal_ref' });
  return problems;
}

export function checkExtractAnswer(answer: ExtractAnswer, refs: readonly number[], fieldNames: readonly string[]): AnswerProblem[] {
  const valid = new Set(refs);
  const problems: AnswerProblem[] = [];
  if (answer.item_ref !== null && !valid.has(answer.item_ref)) problems.push({ field: 'item_ref', message: `${answer.item_ref} is not one of the numbered elements` });
  if (answer.outcome === 'found' && answer.item_ref === null) problems.push({ field: 'item_ref', message: 'outcome "found" needs item_ref' });
  const known = new Set(fieldNames);
  for (const field of answer.fields) {
    if (!known.has(field.name)) problems.push({ field: `fields.${field.name}`, message: 'not a requested field' });
    if (field.ref !== null && !valid.has(field.ref)) problems.push({ field: `fields.${field.name}`, message: `${field.ref} is not one of the numbered elements` });
  }
  return problems;
}
