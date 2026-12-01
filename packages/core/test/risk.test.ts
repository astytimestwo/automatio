import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_RISK, decideGate, describeNextAction } from 'selfheal';

const base = { authorRisk: undefined, heuristics: true, action: 'click', nameMatch: null, paymentForm: false, captchaPresent: false, targetName: 'Save changes' } as const;
const matchName = (name: string) => DEFAULT_RISK.namePatterns.find((source) => new RegExp(source, 'i').test(name)) ?? null;

test('an ordinary click is not gated', () => {
  assert.equal(decideGate(base), null);
});

test('the author can mark a step high risk', () => {
  assert.equal(decideGate({ ...base, authorRisk: 'high' })?.reason, 'author');
});

test('risky names are gated by pattern', () => {
  for (const name of ['Submit payment', 'Pay now', 'Place order', 'Confirm', 'Delete account', 'Transfer funds', 'Purchase']) {
    assert.equal(decideGate({ ...base, targetName: name, nameMatch: matchName(name) })?.reason, 'name-pattern', name);
  }
  for (const name of ['Save changes', 'Export Invoice', 'Sign in', 'Paypal settings', 'Display options']) {
    assert.equal(matchName(name), null, name);
  }
});

test('a submit control in a payment form is gated', () => {
  assert.equal(decideGate({ ...base, paymentForm: true })?.reason, 'payment-form');
});

test('the author can override the heuristics per step', () => {
  assert.equal(decideGate({ ...base, authorRisk: 'low', paymentForm: true, nameMatch: 'pay' }), null);
  assert.equal(decideGate({ ...base, heuristics: false, paymentForm: true, nameMatch: 'pay' }), null);
  assert.equal(decideGate({ ...base, heuristics: false, authorRisk: 'high' })?.reason, 'author');
});

test('a CAPTCHA gates every step and cannot be overridden', () => {
  assert.equal(decideGate({ ...base, authorRisk: 'low', captchaPresent: true })?.reason, 'captcha');
  assert.equal(decideGate({ ...base, action: 'fill', captchaPresent: true })?.reason, 'captcha');
});

test('filling a field is not gated by a name pattern', () => {
  assert.equal(decideGate({ ...base, action: 'fill', nameMatch: 'pay' }), null);
});

test('the banner says exactly what happens next', () => {
  assert.equal(describeNextAction('click', 'Submit payment', 'Submit payment button', null), 'click "Submit payment"');
  assert.equal(describeNextAction('fill', 'Card number', 'Card number field', '••••••'), 'fill "Card number" with ••••••');
});
