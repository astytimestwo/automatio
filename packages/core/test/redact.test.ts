import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Redactor } from 'selfheal';
import { EventBus } from 'selfheal/testing';

test('secret values are replaced wherever they appear', () => {
  const redactor = new Redactor(['hunter2-long', undefined]);
  redactor.add('tok_live_abc123');
  assert.equal(redactor.scrub('password is hunter2-long, token tok_live_abc123'), 'password is ••••••, token ••••••');
  assert.deepEqual(redactor.scrubDeep({ a: ['x hunter2-long'], b: { c: 'tok_live_abc123', n: 5 } }), { a: ['x ••••••'], b: { c: '••••••', n: 5 } });
});

test('a secret that contains another is replaced whole', () => {
  const redactor = new Redactor(['abcdef', 'abcdef-extended']);
  assert.equal(redactor.scrub('value abcdef-extended end'), 'value •••••• end');
});

test('very short secrets do not shred ordinary text', () => {
  const redactor = new Redactor(['ab']);
  assert.equal(redactor.scrub('about a cab'), 'about a cab');
  assert.deepEqual(redactor.secrets(), ['ab'], 'they are still known, for masking field values in the page');
});

test('every event passes through redaction before any consumer sees it', () => {
  const redactor = new Redactor(['s3cr3t-value']);
  const bus = new EventBus('run-1', redactor);
  const seen: string[] = [];
  bus.add({ name: 'test', onEvent: (event) => seen.push(JSON.stringify(event)) });
  bus.emit({ type: 'log', level: 'info', message: 'typed s3cr3t-value into the field', index: 0 });
  bus.emit({ type: 'step.started', index: 0, key: 'k', intent: 'Password field', action: 'fill', selector: '#p', value: 's3cr3t-value', secret: true, url: 'http://x/?q=s3cr3t-value' });
  assert.equal(seen.length, 2);
  for (const line of seen) assert.ok(!line.includes('s3cr3t-value'), line);
});
