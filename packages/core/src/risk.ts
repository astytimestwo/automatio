import type { GateReason } from '@selfheal/protocol';

/**
 * Risk gates are decided by deterministic rules and by the script author. The model
 * never takes part: a page could otherwise talk it out of a gate.
 */
export const DEFAULT_RISK = {
  namePatterns: [
    '\\bpay\\b',
    '\\bpay now\\b',
    '\\bsubmit payment\\b',
    '\\bpurchase\\b',
    '\\bbuy now\\b',
    '\\bplace (the |your )?order\\b',
    '\\bconfirm\\b',
    '\\bdelete\\b',
    '\\bremove account\\b',
    '\\btransfer\\b',
    '\\bsend money\\b',
    '\\bwithdraw\\b',
  ],
  paymentFieldPatterns: ['card.?(number|no)\\b', '\\bcc.?(num|number)\\b', '\\bcvc\\b', '\\bcvv\\b', 'security code', '\\bexpir', '\\biban\\b', 'routing', 'account.?number', 'sort.?code'],
  captchaSelectors: ['.g-recaptcha', '.h-captcha', '.cf-turnstile', '[data-sitekey]', '[class*="captcha" i]', '[id*="captcha" i]', '[aria-label*="captcha" i]'],
  captchaFramePatterns: ['recaptcha', 'hcaptcha', 'turnstile', 'captcha'],
};

export interface RiskInput {
  /** `high` or `low` when the author set it on the step. */
  authorRisk: 'high' | 'low' | undefined;
  heuristics: boolean;
  action: string;
  /** Name pattern that matched the target's accessible name, if any. */
  nameMatch: string | null;
  /** The target is a submit control in a form with payment-like fields. */
  paymentForm: boolean;
  captchaPresent: boolean;
  targetName: string | null;
}

export interface GateDecision {
  reason: GateReason;
  detail: string;
}

/**
 * Decides whether a step must wait for a human.
 *
 * Order matters: a CAPTCHA gates every step and cannot be overridden; an author's
 * explicit `risk` wins over the name and payment heuristics in both directions.
 */
export function decideGate(input: RiskInput): GateDecision | null {
  if (input.captchaPresent) {
    return { reason: 'captcha', detail: 'A CAPTCHA is on the page. It is never solved automatically.' };
  }
  if (input.authorRisk === 'high') {
    return { reason: 'author', detail: 'The step is marked risk: "high".' };
  }
  if (input.authorRisk === 'low' || !input.heuristics) return null;
  if (input.action !== 'click' && input.action !== 'press') return null;
  if (input.paymentForm) {
    return { reason: 'payment-form', detail: 'The target submits a form with payment fields.' };
  }
  if (input.nameMatch) {
    return { reason: 'name-pattern', detail: `The target's name ${JSON.stringify(input.targetName ?? '')} matches the risk pattern /${input.nameMatch}/i.` };
  }
  return null;
}

/** `click "Submit payment"`: what the banner shows as the engine's next move. */
export function describeNextAction(action: string, targetName: string | null, intent: string, value: string | null): string {
  const what = targetName && targetName.trim() !== '' ? targetName.trim() : intent;
  switch (action) {
    case 'fill':
      return `fill "${what}"${value === null ? '' : ` with ${value}`}`;
    case 'select':
      return `select ${value ?? ''} in "${what}"`.replace('  ', ' ');
    case 'press':
      return `press ${value ?? 'a key'} on "${what}"`;
    default:
      return `${action} "${what}"`;
  }
}
