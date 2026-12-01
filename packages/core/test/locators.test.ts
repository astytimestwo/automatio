import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fieldCandidates, itemCandidates, looksGenerated, targetCandidates } from 'selfheal';
import type { ElementFacts } from 'selfheal/testing';

const base: ElementFacts = {
  tag: 'button', inputType: null, role: 'button', name: 'Download PDF', text: 'Download PDF', id: null, nameAttr: null, placeholder: null, labelText: null, ariaLabel: null, title: null, alt: null, href: null,
  valueAttr: null, classes: [], testIds: [], dataAttrs: {}, enabled: true, nthOfType: 2, sameTagSiblings: 3, ancestors: [], column: null, precedingLabel: null, path: '1/0/2',
};

test('machine-generated names are recognised', () => {
  for (const name of ['css-1q2w3e4', 'sc-bdnylx', 'Button_root__a8Xk2', '_3fK2a', 'x1k9d2p7', 'a8f3d2c1', ':r1a:', 'ember123', 'input-4f3a9c', '12345', 'kqzwtpx']) {
    assert.equal(looksGenerated(name), true, name);
  }
  for (const name of ['btn', 'btn-primary', 'invoice-toolbar', 'export-invoice', 'email', 'col-md-6', 'is-active', 'sidebar', 'loginForm']) {
    assert.equal(looksGenerated(name), false, name);
  }
});

test('candidates come out most durable first', () => {
  const facts: ElementFacts = { ...base, testIds: [{ attr: 'data-testid', value: 'export' }], id: 'export-invoice', classes: ['btn', 'btn-export'], labelText: null };
  const kinds = targetCandidates(facts, 'click').map((candidate) => candidate.locator.by);
  assert.equal(kinds[0], 'testid');
  assert.equal(kinds[1], 'role');
  assert.ok(kinds.indexOf('text') > kinds.indexOf('role'));
  assert.ok(kinds.indexOf('css') > kinds.indexOf('text'));
  const last = targetCandidates(facts, 'click').at(-1)!;
  assert.equal(last.fragile, true, 'the positional selector is last and marked fragile');
});

test('generated ids, classes and test ids are never used', () => {
  const facts: ElementFacts = { ...base, id: 'f_8a3k2x', classes: ['css-1q2w3e4', 'sc-bdnylx'], testIds: [{ attr: 'data-testid', value: 'a8f3d2c1' }] };
  const values = targetCandidates(facts, 'click').map((candidate) => JSON.stringify(candidate.locator));
  for (const value of values) {
    assert.ok(!value.includes('f_8a3k2x') && !value.includes('css-1q2w3e4') && !value.includes('sc-bdnylx') && !value.includes('a8f3d2c1'), value);
  }
});

test('form fields prefer label, then placeholder, and never a text locator', () => {
  const facts: ElementFacts = { ...base, tag: 'input', inputType: 'email', role: 'textbox', name: 'Billing email', text: null, labelText: 'Billing email', placeholder: 'you@company.com', nameAttr: 'billing_email' };
  const kinds = targetCandidates(facts, 'fill').map((candidate) => candidate.locator.by);
  assert.deepEqual(kinds.slice(0, 4), ['role', 'role', 'label', 'placeholder']);
  assert.ok(!kinds.includes('text'));
});

test('a password field is not located by role', () => {
  const facts: ElementFacts = { ...base, tag: 'input', inputType: 'password', role: 'textbox', name: 'Password', text: null, labelText: 'Password' };
  const first = targetCandidates(facts, 'fill')[0]!;
  assert.equal(first.locator.by, 'label');
});

test('an enabled twin gets a candidate that excludes disabled elements', () => {
  const candidates = targetCandidates(base, 'click');
  assert.ok(candidates.some((candidate) => candidate.locator.by === 'role' && candidate.locator.disabled === false));
});

test('table fields prefer the column header; card fields the label before them', () => {
  const cell: ElementFacts = { ...base, tag: 'td', role: 'cell', name: '$4,820.00', text: '$4,820.00', column: 'Amount' };
  assert.deepEqual(fieldCandidates(cell, { relativeSteps: [{ tag: 'td', nthOfType: 5, classes: [] }], label: null })[0]!.locator, { by: 'column', header: 'Amount' });
  const dd: ElementFacts = { ...base, tag: 'dd', role: null, name: null, text: '$4,820.00', precedingLabel: 'Amount' };
  const kinds = fieldCandidates(dd, { relativeSteps: [{ tag: 'dl', nthOfType: 1, classes: ['dl'] }, { tag: 'dd', nthOfType: 3, classes: [] }], label: 'Amount' });
  assert.ok(kinds.some((candidate) => candidate.locator.by === 'labelled'));
  assert.equal(kinds.at(-1)!.fragile, true);
});

test('item candidates anchor on a stable parent', () => {
  const row: ElementFacts = { ...base, tag: 'article', role: 'article', classes: ['invoice-card'], ancestors: [{ tag: 'div', id: null, classes: ['invoice-cards'], role: null, name: null, testIds: [], nthOfType: 1 }] };
  assert.deepEqual(itemCandidates(row)[0]!.locator, { by: 'css', value: 'div.invoice-cards > article.invoice-card' });
});
