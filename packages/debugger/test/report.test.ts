// The standalone report: which frames go in, and that trace content cannot break out of the page.
// (The report is opened in a real browser, offline, in packages/chaos/test/debugger.e2e.test.ts.)
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildReport, chooseFrames } from '@selfheal/debugger';
import type { EngineEvent } from '@selfheal/protocol';

const base = { v: 1, seq: 0, ts: 1, runId: 'r' };
const frame = (n: number) => ({ ...base, type: 'frame', frame: n, file: `frames/${String(n).padStart(6, '0')}.jpg`, meta: { deviceWidth: 1280, deviceHeight: 720, offsetTop: 0, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0 } }) as unknown as EngineEvent;
const mark = (type: string, extra: Record<string, unknown> = {}) => ({ ...base, type, ...extra }) as unknown as EngineEvent;
const numbers = (files: Set<string>) => [...files].map((file) => Number(file.slice(7, 13))).sort((a, b) => a - b);

test('when frames have to be dropped, the ones just before a step, a heal and the end stay', () => {
  const events = [frame(0), frame(1), frame(2), mark('step.finished'), frame(3), frame(4), frame(5), mark('heal.started'), frame(6), frame(7), frame(8), frame(9), mark('run.finished')];
  assert.deepEqual(numbers(chooseFrames(events, 100)), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(numbers(chooseFrames(events, 3)), [2, 5, 9]);
  assert.deepEqual(numbers(chooseFrames(events, 5)), [0, 2, 5, 8, 9]);
  // Fewer than the landmarks: still the first and the last of them.
  assert.deepEqual(numbers(chooseFrames(events, 2)), [2, 9]);
  assert.deepEqual(numbers(chooseFrames(events, 1)), [9]);
});

test('text from the page cannot end the report’s script or title, files outside the trace are not read, paths are shortened', () => {
  const project = mkdtempSync(join(tmpdir(), 'report-'));
  const trace = join(project, '.selfheal', 'traces', 't1');
  mkdirSync(join(trace, 'frames'), { recursive: true });
  mkdirSync(join(trace, 'heals', '02-1'), { recursive: true });
  writeFileSync(join(trace, 'frames', '000000.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(join(project, 'outside.jpg'), 'not for the report');
  writeFileSync(join(trace, 'heals', '02-1', 'tree.txt'), '[1] button "</script><script>window.pwned = 1</script>"');
  writeFileSync(join(trace, 'heals', '02-1', 'other.txt'), 'a file the report does not know');
  const hostile = '</script><script>window.pwned = 1</script><!--';
  const events = [
    mark('run.started', { workflow: `w</title>${hostile}`, script: join(project, 'src', 'flow.ts'), traceDir: trace, cacheFile: join(project, '.selfheal', 'w.json'), healing: { enabled: false, reason: null, provider: null, model: null }, viewport: { width: 1280, height: 720 }, limits: { maxRunUsd: 0, maxHealsPerRun: 0, maxAttemptsPerStep: 1 } }),
    frame(0),
    { ...frame(1), file: '../../../outside.jpg' } as unknown as EngineEvent,
    mark('step.started', { index: 0, key: 'k', intent: hostile, action: 'click', selector: '#x', value: null, secret: false, url: 'http://localhost/' }),
    mark('log', { level: 'info', message: `saved to ${join(homedir(), 'downloads', 'x.pdf')}`, index: null }),
    mark('run.finished', { status: 'failed' }),
  ];
  writeFileSync(join(trace, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'));

  const { html, data } = buildReport({ traceDir: trace });
  // Exactly the two script elements of the template close; nothing in the data or the bundle does.
  assert.equal(html.match(/<\/script/gi)!.length, 2);
  assert.equal(html.match(/<script/gi)!.length, 2);
  assert.equal(html.match(/<\/title/gi)!.length, 1);
  assert.ok(!html.includes('<!--'));
  assert.ok(html.includes('&lt;/title&gt;'));
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'"/);
  // The text itself survives, as data.
  assert.equal((data.events.find((event) => event.type === 'step.started') as { intent: string }).intent, hostile);
  assert.equal(data.texts['heals/02-1/tree.txt'], '[1] button "</script><script>window.pwned = 1</script>"');
  assert.deepEqual(Object.keys(data.texts), ['heals/02-1/tree.txt']);
  assert.deepEqual(Object.keys(data.images), ['frames/000000.jpg']);
  assert.deepEqual(data.frames, { kept: 1, total: 2 });
  assert.equal(data.events.filter((event) => event.type === 'frame').length, 1);
  assert.ok(!html.includes('not for the report'));
  // Where the project and the home directory are on this machine is not part of the report.
  assert.ok(!html.includes(project));
  assert.ok(!html.includes(homedir()));
  const started = data.events.find((event) => event.type === 'run.started') as { script: string; cacheFile: string; traceDir: string };
  assert.deepEqual([started.script, started.cacheFile, started.traceDir], ['src/flow.ts', '.selfheal/w.json', '.selfheal/traces/t1']);
  assert.equal((data.events.find((event) => event.type === 'log') as { message: string }).message, 'saved to ~/downloads/x.pdf');
  assert.throws(() => buildReport({ traceDir: project }), /is not a trace directory/);

  // A script and a cache that live somewhere else entirely still do not show where.
  const elsewhere = mkdtempSync(join(tmpdir(), 'elsewhere-'));
  writeFileSync(join(elsewhere, 'w.json'), JSON.stringify({ version: 1, workflow: 'w', steps: {}, handlers: [] }));
  const moved = events.map((event) => ((event as { type: string }).type === 'run.started' ? { ...event, script: '/opt/ci/work/jobs/flow.ts', cacheFile: join(elsewhere, 'w.json') } : event));
  writeFileSync(join(trace, 'events.jsonl'), [...moved, mark('cache', { change: 'healed', key: 'k', locator: null, file: join(elsewhere, 'w.json') })].map((event) => JSON.stringify(event)).join('\n'));
  const far = buildReport({ traceDir: trace });
  assert.ok(!far.html.includes('/opt/ci') && !far.html.includes(elsewhere) && !far.html.includes(project));
  const farStart = far.data.events.find((event) => event.type === 'run.started') as { script: string; cacheFile: string };
  assert.equal(farStart.script, 'jobs/flow.ts');
  assert.equal(far.data.cache?.file, farStart.cacheFile);
  assert.equal((far.data.events.find((event) => event.type === 'cache') as { file: string }).file, farStart.cacheFile);
});
