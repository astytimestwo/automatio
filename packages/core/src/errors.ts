import type { FailureClass } from '@selfheal/protocol';

export interface StepDiagnostics {
  workflow: string;
  stepKey: string;
  intent: string;
  action: string;
  url: string;
  /** Selectors that were tried, in order, with what happened to each. */
  tried: Array<{ source: string; selector: string; result: string }>;
  /** One line per heal attempt. */
  heals: string[];
  /** Why no heal was attempted, when none was. */
  noHealReason: string | null;
  traceDir: string | null;
}

/** A step failed and could not be recovered. The message is written to be read in a CI log. */
export class StepError extends Error {
  readonly failure: FailureClass | null;
  readonly diagnostics: StepDiagnostics;

  constructor(headline: string, failure: FailureClass | null, diagnostics: StepDiagnostics, options?: { cause?: unknown }) {
    const lines = [headline];
    lines.push(`  step:     ${diagnostics.action} "${diagnostics.intent}" (${diagnostics.workflow}/${diagnostics.stepKey})`);
    lines.push(`  page:     ${diagnostics.url}`);
    for (const attempt of diagnostics.tried) lines.push(`  tried:    ${attempt.source}: ${attempt.selector} → ${attempt.result}`);
    for (const heal of diagnostics.heals) lines.push(`  heal:     ${heal}`);
    if (diagnostics.noHealReason) lines.push(`  no heal:  ${diagnostics.noHealReason}`);
    if (diagnostics.traceDir) lines.push(`  trace:    ${diagnostics.traceDir}`);
    super(lines.join('\n'), options);
    this.name = 'StepError';
    this.failure = failure;
    this.diagnostics = diagnostics;
  }
}

/** The run was aborted from the debugger. */
export class AbortError extends Error {
  constructor(message = 'The run was aborted.') {
    super(message);
    this.name = 'AbortError';
  }
}

/** A step was called after the run ended. */
export class RunFinishedError extends Error {
  constructor() {
    super('This run has already finished. Call selfheal() again to start a new run.');
    this.name = 'RunFinishedError';
  }
}

/** Extraction read the page, but the data did not validate against the schema. */
export class ExtractionError extends StepError {
  readonly issues: Array<{ path: string; message: string }>;
  constructor(headline: string, issues: Array<{ path: string; message: string }>, diagnostics: StepDiagnostics) {
    const detail = issues
      .slice(0, 12)
      .map((issue) => `  invalid:  ${issue.path || '(root)'}: ${issue.message}`)
      .join('\n');
    super(detail ? `${headline}\n${detail}` : headline, 'invalid-data', diagnostics);
    this.name = 'ExtractionError';
    this.issues = issues;
  }
}
