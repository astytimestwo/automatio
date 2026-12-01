import { type AuthoredTarget, describeLocator } from '@selfheal/protocol';
import type { DownloadInfo, DownloadWatch, Driver, ElementQuery } from './driver.ts';
import { onElement, onElements } from './inpage.ts';
import { type BusyTracker, pollUntil } from './probe.ts';

/**
 * What success looks like for a step. Post-conditions are the strongest protection
 * against a heal that acts on the wrong element: a heal is only trusted, and only
 * cached, when they hold.
 */
export interface Expectation {
  /** The page URL contains this string or matches this pattern. */
  url?: string | RegExp;
  /** This element is visible afterwards. */
  visible?: AuthoredTarget;
  /** This element is gone or hidden afterwards. */
  hidden?: AuthoredTarget;
  /** A download starts. */
  download?: boolean;
  /** The target field holds this value afterwards. */
  value?: string | RegExp;
  /** An element contains this text afterwards. */
  text?: { in: AuthoredTarget; contains: string | RegExp };
  /** Overrides the default post-condition timeout for this step. */
  timeoutMs?: number;
}

export interface ExpectationResult {
  ok: boolean;
  /** One entry per condition, with what was observed. */
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  download: DownloadInfo | null;
}

export function describeExpectation(expectation: Expectation): string[] {
  const out: string[] = [];
  if (expectation.url !== undefined) out.push(`the URL ${typeof expectation.url === 'string' ? `contains "${expectation.url}"` : `matches ${String(expectation.url)}`}`);
  if (expectation.visible !== undefined) out.push(`${describeLocator(expectation.visible)} is visible`);
  if (expectation.hidden !== undefined) out.push(`${describeLocator(expectation.hidden)} is gone`);
  if (expectation.download) out.push('a download starts');
  if (expectation.value !== undefined) out.push('the field holds the expected value');
  if (expectation.text !== undefined) out.push(`${describeLocator(expectation.text.in)} contains ${typeof expectation.text.contains === 'string' ? `"${expectation.text.contains}"` : String(expectation.text.contains)}`);
  return out;
}

function matches(actual: string, expected: string | RegExp): boolean {
  if (typeof expected === 'string') return actual.includes(expected);
  expected.lastIndex = 0;
  return expected.test(actual);
}

async function anyVisible(query: ElementQuery): Promise<boolean> {
  try {
    if ((await query.count()) === 0) return false;
    const briefs = await query.evaluateAll(onElements('briefAll'), { limit: 5 });
    return briefs.some((brief) => brief.rect.width > 0 && brief.rect.height > 0);
  } catch {
    return false;
  }
}

/**
 * Waits for every condition to hold at the same moment, up to the timeout. Returns
 * what was observed last, condition by condition.
 */
export async function checkExpectation(
  expectation: Expectation,
  context: { driver: Driver; target: ElementQuery | null; download: DownloadWatch | null; timeoutMs: number; busy: BusyTracker | null; isAborted: () => boolean; secret: boolean },
): Promise<ExpectationResult> {
  const { driver } = context;
  const timeoutMs = expectation.timeoutMs ?? context.timeoutMs;

  const look = async (): Promise<{ done: boolean; value: ExpectationResult }> => {
    const checks: ExpectationResult['checks'] = [];
    if (expectation.url !== undefined) {
      const url = driver.url();
      checks.push({ name: 'url', ok: matches(url, expectation.url), detail: `URL is ${url}` });
    }
    if (expectation.visible !== undefined) {
      const ok = await anyVisible(driver.query(expectation.visible));
      checks.push({ name: 'visible', ok, detail: `${describeLocator(expectation.visible)} is ${ok ? 'visible' : 'not visible'}` });
    }
    if (expectation.hidden !== undefined) {
      const ok = !(await anyVisible(driver.query(expectation.hidden)));
      checks.push({ name: 'hidden', ok, detail: `${describeLocator(expectation.hidden)} is ${ok ? 'gone' : 'still visible'}` });
    }
    if (expectation.download) {
      const seen = context.download?.seen() ?? null;
      checks.push({ name: 'download', ok: seen !== null, detail: seen ? `download started: ${seen.suggestedFilename}` : 'no download started' });
    }
    if (expectation.value !== undefined && context.target) {
      let ok = false;
      let detail = 'the field could not be read';
      try {
        if (typeof expectation.value === 'string') {
          ok = await context.target.evaluate(onElement('valueMatches'), { expected: expectation.value });
          detail = ok ? 'the field holds the expected value' : 'the field holds a different value';
        } else {
          const actual = await context.target.evaluate(onElement('readValue'), null);
          ok = matches(actual, expectation.value);
          detail = ok ? 'the field value matches' : context.secret ? 'the field value does not match' : `the field holds "${actual.slice(0, 60)}"`;
        }
      } catch {
        // Keep the default detail.
      }
      checks.push({ name: 'value', ok, detail });
    }
    if (expectation.text !== undefined) {
      let ok = false;
      let detail = `${describeLocator(expectation.text.in)} was not found`;
      try {
        const query = driver.query(expectation.text.in);
        if ((await query.count()) > 0) {
          const texts = await query.evaluateAll(onElements('texts'), { limit: 5, max: 4000 });
          ok = texts.some((text) => matches(text, expectation.text!.contains));
          detail = ok ? 'the text is present' : `text is "${(texts[0] ?? '').slice(0, 60)}"`;
        }
      } catch {
        // Keep the default detail.
      }
      checks.push({ name: 'text', ok, detail });
    }
    const ok = checks.every((check) => check.ok);
    return { done: ok, value: { ok, checks, download: context.download?.seen() ?? null } };
  };

  const result = await pollUntil(look, { quietMs: timeoutMs, maxMs: Math.max(timeoutMs * 2, timeoutMs + 5000) }, context.busy, context.isAborted);
  return result.value;
}

export function hasConditions(expectation: Expectation | undefined): expectation is Expectation {
  if (!expectation) return false;
  return expectation.url !== undefined || expectation.visible !== undefined || expectation.hidden !== undefined || !!expectation.download || expectation.value !== undefined || expectation.text !== undefined;
}
