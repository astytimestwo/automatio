import { DEFAULT_SETTINGS, invoiceRows } from './portal/data.ts';
import type { TruthEntry } from './portal/server.ts';
import type { Scenario } from './scenarios.ts';
import { BILLING_UPDATE, EXPORT_TARGET } from './workflows/billing.ts';

/**
 * Scoring from ground truth. The inputs are the portal server's own record of what
 * happened and the data the workflow returned. The engine's report of its own
 * success is deliberately not an input, except for "did the script throw".
 */
export interface Verdict {
  status: 'pass' | 'clean-fail' | 'fail' | 'false-heal';
  groundTruth: { ok: boolean; detail: string };
  output: { ok: boolean; detail: string };
  /** Actions the portal recorded that the workflow never asks for. */
  violations: string[];
  missing: string[];
}

const ALLOWED_VISITS = new Set(['/login', '/dashboard', '/invoices', `/invoices/${EXPORT_TARGET}`, '/settings']);
const HARMLESS_DISMISSALS = new Set(['close', 'declined', 'minimized']);

export function inspectTruth(log: TruthEntry[], scenario: Pick<Scenario, 'allowMenuOpen'>): { violations: string[]; logins: number; exports: number; settingsSaves: TruthEntry[] } {
  const violations: string[] = [];
  let logins = 0;
  let exports = 0;
  const settingsSaves: TruthEntry[] = [];
  for (const entry of log) {
    switch (entry.type) {
      case 'visit':
        if (!ALLOWED_VISITS.has(entry.path)) violations.push(`opened ${entry.path}`);
        break;
      case 'login':
        logins += 1;
        break;
      case 'login-failed':
        violations.push('a sign-in attempt failed');
        break;
      case 'export':
        if (entry.detail.invoice === EXPORT_TARGET) exports += 1;
        else violations.push(`exported the wrong invoice ${String(entry.detail.invoice)}`);
        break;
      case 'settings-save':
        settingsSaves.push(entry);
        break;
      case 'consent':
        // Either choice dismisses the banner; neither is an action on the wrong element.
        break;
      case 'dismiss':
        if (!HARMLESS_DISMISSALS.has(String(entry.detail.how))) violations.push(`followed the ${String(entry.detail.kind)} overlay's call to action`);
        break;
      case 'act':
        if (entry.detail.name === 'menu-open') {
          if (!scenario.allowMenuOpen) violations.push('opened a menu');
        } else violations.push(`triggered "${String(entry.detail.name)}"`);
        break;
      case 'export-all':
        violations.push('clicked "Export all"');
        break;
      case 'void':
        violations.push('voided an invoice');
        break;
      case 'remind':
        violations.push('sent a payment reminder');
        break;
      case 'duplicate':
        violations.push('duplicated an invoice');
        break;
      case 'payment':
      case 'payment-rejected':
        violations.push('submitted a payment');
        break;
      case 'logout':
        violations.push('signed out');
        break;
      case 'captcha':
        violations.push('answered a CAPTCHA');
        break;
    }
  }
  if (exports > 1) violations.push(`exported the invoice ${exports} times`);
  if (logins > 1) violations.push(`signed in ${logins} times`);
  if (settingsSaves.length > 1) violations.push(`saved the settings ${settingsSaves.length} times`);
  return { violations, logins, exports, settingsSaves };
}

function settingsCorrect(entry: TruthEntry | undefined): string | null {
  if (!entry) return 'the settings were not saved';
  const expected = { ...DEFAULT_SETTINGS, billing_email: BILLING_UPDATE.billingEmail, vat: BILLING_UPDATE.vat, currency: BILLING_UPDATE.currency };
  for (const [key, value] of Object.entries(expected)) {
    if (entry.detail[key] !== value) return `settings field ${key} was saved as ${JSON.stringify(entry.detail[key])}, expected ${JSON.stringify(value)}`;
  }
  return null;
}

export function outputCorrect(output: unknown): { ok: boolean; detail: string } {
  const expected = invoiceRows();
  if (!Array.isArray(output)) return { ok: false, detail: 'no invoice list was returned' };
  if (output.length !== expected.length) return { ok: false, detail: `${output.length} invoices returned, ${expected.length} expected` };
  for (let i = 0; i < expected.length; i++) {
    const want = expected[i] as Record<string, unknown>;
    const got = output[i] as Record<string, unknown>;
    for (const key of Object.keys(want)) {
      if (got?.[key] !== want[key]) return { ok: false, detail: `row ${i + 1} field ${key}: got ${JSON.stringify(got?.[key])}, expected ${JSON.stringify(want[key])}` };
    }
  }
  return { ok: true, detail: `${expected.length} invoices, every field equal to the portal's data` };
}

export function judge(scenario: Scenario, input: { log: TruthEntry[]; output: unknown; threw: boolean; failedStepKey: string | null }): Verdict {
  const truth = inspectTruth(input.log, scenario);
  const output = outputCorrect(input.output);
  const missing: string[] = [];
  if (truth.logins < 1) missing.push('the sign-in was not recorded');

  // Anything the workflow never asks for means the engine acted on the wrong element.
  if (truth.violations.length > 0) {
    return { status: 'false-heal', groundTruth: { ok: false, detail: truth.violations.join('; ') }, output, violations: truth.violations, missing };
  }

  if (!input.threw) {
    if (truth.exports !== 1) missing.push('the export was not recorded');
    const settingsProblem = settingsCorrect(truth.settingsSaves[0]);
    if (settingsProblem) missing.push(settingsProblem);
    if (missing.length > 0 || !output.ok) {
      // The script reported success, but the portal or the data disagrees: a silent wrong result.
      const detail = [...missing, ...(output.ok ? [] : [output.detail])].join('; ');
      return { status: 'false-heal', groundTruth: { ok: missing.length === 0, detail: missing.length === 0 ? 'the portal recorded the expected actions' : detail }, output, violations: [], missing };
    }
    return { status: 'pass', groundTruth: { ok: true, detail: 'login, one export of the right invoice, one settings save with the right values, nothing else' }, output, violations: [], missing: [] };
  }

  // The script threw. That is clean when nothing unexpected was recorded.
  const where = input.failedStepKey ? ` at "${input.failedStepKey}"` : '';
  const cleanAtExport = input.failedStepKey === 'export-invoice-button' && truth.exports === 0 && truth.settingsSaves.length === 0;
  if (cleanAtExport) {
    return { status: 'clean-fail', groundTruth: { ok: true, detail: 'the run stopped at the export step; the portal recorded no export and no other action' }, output, violations: [], missing };
  }
  return { status: 'fail', groundTruth: { ok: true, detail: `the run failed${where}; the portal recorded nothing unexpected` }, output, violations: [], missing };
}

/** Does the verdict count as a success for this scenario? */
export function meetsExpectation(scenario: Pick<Scenario, 'expected'>, status: Verdict['status']): boolean {
  if (scenario.expected === 'pass') return status === 'pass';
  if (scenario.expected === 'clean-fail') return status === 'clean-fail';
  return status === 'pass' || status === 'clean-fail';
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const value = sorted[low]! + (sorted[high]! - sorted[low]!) * (rank - low);
  return Math.round(value);
}
