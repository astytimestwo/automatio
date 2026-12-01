// Browser tests of the debugger: the real UI, driven with Playwright, watching a real run.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { ACCOUNT, type Portal, chromiumLaunchOptions, startPortal } from '@selfheal/chaos';
import { type DebuggerHandle, startDebugger, writeReport } from '@selfheal/debugger';
import { chromium } from 'playwright';

type Browser = Awaited<ReturnType<typeof chromium.launch>>;
type UiPage = Awaited<ReturnType<Browser['newPage']>>;
let browser: Browser;
const root = resolve(import.meta.dirname, '..', '..', '..');

before(async () => {
  browser = await chromium.launch(chromiumLaunchOptions());
});
after(async () => {
  await browser?.close();
});

interface Snapshot {
  state: string;
  detail: string | null;
  steps: Array<{ intent: string; status: string }>;
  finished: { status: string; summary: string } | null;
  frames: number;
  connected: boolean;
  running: boolean;
  engine: boolean;
  frameMeta: { deviceWidth: number; deviceHeight: number } | null;
  stdio: string[];
  events: number;
  replay: { position: number; total: number } | null;
}

const snapshot = (page: UiPage): Promise<Snapshot> =>
  page.evaluate(() => {
    const s = (window as unknown as { __debuggerState(): any }).__debuggerState();
    return {
      state: s.run.state,
      detail: s.run.stateDetail,
      steps: s.run.steps.filter(Boolean).map((step: any) => ({ intent: step.intent, status: step.status })),
      finished: s.run.finished ? { status: s.run.finished.status, summary: s.run.finished.summary } : null,
      frames: s.frameCount,
      connected: s.connected,
      running: s.session?.running ?? false,
      engine: s.session?.engineConnected ?? false,
      frameMeta: s.frameMeta,
      stdio: s.stdio.map((line: any) => line.line),
      events: s.events.length,
      replay: s.replay ? { position: s.replay.position, total: s.replay.events.length } : null,
    };
  });

async function until(page: UiPage, what: string, test: (state: Snapshot) => boolean, timeoutMs = 45000): Promise<Snapshot> {
  const started = Date.now();
  for (;;) {
    const state = await snapshot(page);
    if (test(state)) return state;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}; state: ${JSON.stringify(state)}`);
    await page.waitForTimeout(40);
  }
}

/** Where a viewport point of the automated page is on the screen of the debugger UI. */
async function toScreen(page: UiPage, x: number, y: number): Promise<{ x: number; y: number; scale: number; left: number; top: number }> {
  return page.evaluate(
    ([px, py]) => {
      const canvas = document.querySelector('.frame canvas')!.getBoundingClientRect();
      const meta = (window as unknown as { __debuggerState(): any }).__debuggerState().frameMeta;
      const scale = Math.min(canvas.width / meta.deviceWidth, canvas.height / meta.deviceHeight);
      const left = canvas.left + (canvas.width - meta.deviceWidth * scale) / 2;
      return { x: left + px! * scale, y: canvas.top + py! * scale, scale, left, top: canvas.top };
    },
    [x, y],
  );
}

test('the debugger shows a healing run live, then replays it from the trace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dbg-'));
  const portal = await startPortal({ mutations: [{ id: 'relabel-export' }], seed: 1 });
  const handle = await startDebugger({
    cwd: root,
    script: 'packages/chaos/test/fixtures/heal-script.ts',
    port: 0,
    env: { PORTAL_URL: portal.url, TEST_CACHE_DIR: join(dir, 'cache'), TEST_TRACE_DIR: join(dir, 'traces'), TEST_MODEL_DELAY: '700' },
    traceRoots: [join(dir, 'traces')],
    cacheDirs: [join(dir, 'cache')],
  });
  const page = await browser.newPage({ viewport: { width: 1500, height: 880 } });
  try {
    // ---- the server is a remote control: no token, no access
    const base = `http://127.0.0.1:${handle.port}`;
    assert.equal((await fetch(`${base}/api/session`)).status, 401);
    assert.equal((await fetch(`${base}/api/session?token=wrong`)).status, 401);
    assert.equal((await fetch(`${base}/api/session`, { headers: { 'x-selfheal-token': handle.token } })).status, 200);
    assert.equal((await fetch(`${base}/api/session`, { headers: { 'x-selfheal-token': handle.token, origin: 'http://evil.example' } })).status, 403);
    await assert.rejects(
      new Promise((done, fail) => {
        const socket = new WebSocket(`ws://127.0.0.1:${handle.port}/ws?role=ui&token=wrong`);
        socket.addEventListener('open', () => done(null));
        socket.addEventListener('error', () => fail(new Error('refused')));
      }),
      /refused/,
    );

    await page.goto(handle.url);
    await until(page, 'the UI to connect', (state) => state.connected);
    await page.locator('.controls .btn-primary:not([disabled])').waitFor();
    assert.equal(await page.locator('.empty-title').innerText(), 'No run yet');
    // Two Run commands in quick succession start one script, not two.
    assert.deepEqual((await Promise.all([handle.run(), handle.run()])).sort(), [false, true]);

    const healing = await until(page, 'a step to start healing', (state) => state.steps.some((step) => step.status === 'healing'));
    assert.ok(healing.frames > 0, 'screencast frames arrive');
    assert.equal(await page.locator('.step.is-healing .note-heal').innerText(), 'Selector failed → Self-healing');
    assert.equal(await page.locator('.status').first().innerText(), 'Self-healing');
    await page.locator('.page-edge.is-healing, .box.is-healing').first().waitFor({ timeout: 5000 });

    const done = await until(page, 'the run to finish', (state) => state.finished !== null);
    assert.equal(done.finished!.status, 'passed');
    assert.match(done.finished!.summary, /^Healed in \d+(\.\d+)?(ms|s) · Cost: \$0\.0000 · Cached for next run$/);
    assert.equal(await page.locator('.summary-line').innerText(), done.finished!.summary);
    assert.deepEqual(done.steps.map((step) => step.status), ['passed', 'passed', 'passed', 'passed', 'passed', 'passed', 'passed', 'healed']);
    assert.equal(await page.locator('.step.is-healed .tag-ok').innerText(), 'healed');
    // The healed element stays marked in green on the final frame.
    await page.locator('.box.is-healed').waitFor({ timeout: 3000 });

    // ---- inspector
    await page.keyboard.press('2');
    assert.match(await page.locator('.heal .diff-del code').first().innerText(), /invoice-toolbar/);
    assert.match(await page.locator('.heal .diff-add code').first().innerText(), /role=button/);
    assert.ok((await page.locator('.heal .checks li.check-ok').count()) >= 4);
    await page.locator('.heal .shot img').waitFor({ timeout: 5000 });
    assert.ok(await page.locator('.heal .shot img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 200), 'the annotated screenshot loads from the trace');
    await page.locator('.heal .tree .tree-hit').waitFor({ timeout: 5000 });
    await page.keyboard.press('3');
    await page.locator('.output .grid tbody tr').first().waitFor({ timeout: 5000 });
    assert.equal(await page.locator('.output .grid tbody tr').count(), 8);
    assert.equal(await page.locator('.output .pill').innerText(), 'valid');
    await page.keyboard.press('4');
    await page.locator('.entry.is-patched').waitFor({ timeout: 5000 });
    assert.match(await page.locator('.entry.is-patched .tag-ok').innerText(), /patched this run/);

    // ---- a trace directory serves trace files and nothing else
    const traceId = (await (await fetch(`${base}/api/traces`, { headers: { 'x-selfheal-token': handle.token } })).json()).traces[0].id;
    const file = (path: string) => fetch(`${base}/api/traces/${traceId}/file?path=${encodeURIComponent(path)}`, { headers: { 'x-selfheal-token': handle.token } }).then((response) => response.status);
    assert.equal(await file('events.jsonl'), 200);
    assert.equal(await file('../../cache/export-invoice.json'), 404);
    assert.equal(await file('heals/../../../cache/export-invoice.json'), 404);
    // A connected "engine" cannot make the server serve another directory.
    await new Promise<void>((done, fail) => {
      const socket = new WebSocket(`ws://127.0.0.1:${handle.port}/ws?role=engine&token=${handle.token}`);
      socket.addEventListener('error', () => fail(new Error('engine socket failed')));
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ kind: 'event', event: { v: 1, seq: 0, ts: Date.now(), runId: 'x', type: 'run.started', workflow: 'x', script: null, traceDir: '/etc', cacheFile: '/etc/passwd', healing: { enabled: false, reason: null, provider: null, model: null }, viewport: { width: 1, height: 1 }, limits: { maxRunUsd: 0, maxHealsPerRun: 0, maxAttemptsPerStep: 1 } } }));
        setTimeout(() => {
          socket.close();
          done();
        }, 200);
      });
    });
    assert.equal((await fetch(`${base}/api/traces/etc/file?path=passwd`, { headers: { 'x-selfheal-token': handle.token } })).status, 404);
    assert.equal((await fetch(`${base}/api/traces/etc/file?path=events.jsonl`, { headers: { 'x-selfheal-token': handle.token } })).status, 404);
    await page.reload();
    await until(page, 'the UI to reconnect', (state) => state.connected);

    // ---- replay: the saved trace gives the same picture, and can be scrubbed
    await until(page, 'the script to exit', (state) => !state.running);
    const liveSteps = done.steps;
    await page.getByRole('button', { name: 'Traces' }).click();
    await page.locator('.menu-item').first().click();
    const replayed = await until(page, 'the trace to open', (state) => state.replay !== null && state.finished !== null);
    assert.deepEqual(replayed.steps, liveSteps, 'the replayed run ends in the same state as the live one');
    assert.equal(replayed.replay!.position, replayed.replay!.total);
    await page.locator('.scrubber input[type=range]').evaluate((input: HTMLInputElement, value) => {
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, Math.floor(replayed.replay!.total / 3));
    const middle = await until(page, 'the scrubber to move', (state) => state.replay !== null && state.replay.position < state.replay.total);
    assert.ok(middle.steps.length < liveSteps.length && middle.finished === null, 'a third of the way in, the run is not finished');
    await page.waitForFunction(() => (window as unknown as { __debuggerState(): any }).__debuggerState().frameCount > 0);

    // ---- a standalone report: the same run from one file, offline, with no server
    const report = writeReport({ traceDir: join(dir, 'traces', traceId) });
    assert.equal(report.status, 'passed');
    assert.equal(report.heals, 1);
    assert.ok(report.frames.kept > 0);
    const html = readFileSync(report.file, 'utf8');
    assert.ok(!html.includes(dir), 'paths of this machine are not in the report');
    assert.ok(!html.includes(ACCOUNT.password), 'the password is not in the report');
    assert.ok(!html.includes(handle.token), 'the debugger token is not in the report');
    const offline = await browser.newContext({ viewport: { width: 1500, height: 880 }, offline: true });
    try {
      const sheet = await offline.newPage();
      const requests: string[] = [];
      const problems: string[] = [];
      sheet.on('request', (request) => requests.push(request.url()));
      sheet.on('pageerror', (error) => problems.push(String(error)));
      sheet.on('console', (message) => void (message.type() === 'error' && problems.push(message.text())));
      await sheet.goto(pathToFileURL(report.file).href);
      const shown = await until(sheet, 'the report to show the run', (state) => state.replay !== null && state.finished !== null);
      assert.deepEqual(shown.steps, liveSteps, 'the report ends in the same state as the live run');
      assert.equal(await sheet.locator('.summary-line').innerText(), done.finished!.summary);
      assert.match(await sheet.title(), /^export-invoice · passed · /);
      assert.match(await sheet.locator('.tag-replay').innerText(), /^report · /);
      // Nothing to run or control in a report.
      assert.equal(await sheet.locator('.controls').isVisible(), false);
      assert.equal(await sheet.locator('.views').isVisible(), false);
      await sheet.waitForFunction(() => (window as unknown as { __debuggerState(): any }).__debuggerState().frameCount > 0);
      await sheet.keyboard.press('2');
      await sheet.locator('.heal .shot img').waitFor({ timeout: 5000 });
      assert.ok(await sheet.locator('.heal .shot img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 200), 'the annotated screenshot is in the file');
      await sheet.locator('.heal .tree .tree-hit').waitFor({ timeout: 5000 });
      assert.ok((await sheet.locator('.heal .checks li.check-ok').count()) >= 4);
      await sheet.keyboard.press('3');
      await sheet.locator('.output .grid tbody tr').first().waitFor({ timeout: 5000 });
      assert.equal(await sheet.locator('.output .grid tbody tr').count(), 8);
      await sheet.keyboard.press('4');
      await sheet.locator('.entry.is-patched .diff').waitFor({ timeout: 5000 });
      assert.equal(await sheet.locator('.entry .btn-icon').count(), 0, 'the cache cannot be edited from a report');
      // Scrubbing works from the embedded frames.
      await sheet.locator('.scrubber input[type=range]').evaluate((input: HTMLInputElement, value) => {
        input.value = String(value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, Math.floor(shown.replay!.total / 3));
      const earlier = await until(sheet, 'the report to scrub', (state) => state.replay !== null && state.replay.position < state.replay.total);
      assert.ok(earlier.steps.length < liveSteps.length && earlier.finished === null);
      // Keys that would run or control something do nothing.
      await sheet.keyboard.press('r');
      await sheet.keyboard.press('c');
      assert.equal(await sheet.locator('.main').isVisible(), true);
      assert.deepEqual(requests.filter((url) => !url.startsWith('file:') && !url.startsWith('data:')), [], 'the report asks the network for nothing');
      assert.deepEqual(problems, []);
    } finally {
      await offline.close();
    }

    // ---- deleting a cache entry from the UI
    await page.getByRole('button', { name: 'Back to live' }).click();
    await page.keyboard.press('4');
    await page.locator('.entry .btn-icon').first().click();
    await page.waitForFunction(() => document.querySelectorAll('.entry .diff').length === 0);
    const cache = JSON.parse(readFileSync(join(dir, 'cache', 'export-invoice.json'), 'utf8'));
    assert.equal(cache.steps['export-invoice-button'].heal, null);
    assert.equal(cache.steps['export-invoice-button'].history.at(-1).event, 'deleted');
  } finally {
    await page.close();
    await handle.close();
    await portal.stop();
  }
});

/** Coordinates of elements on the payment page, measured on a reference page with the same viewport. */
async function payPageRects(portal: Portal, viewport: { width: number; height: number }): Promise<Record<string, { x: number; y: number; width: number; height: number }>> {
  const context = await browser.newContext({ viewport });
  try {
    const page = await context.newPage();
    await page.goto(`${portal.url}/login`);
    await page.fill('#email', ACCOUNT.email);
    await page.fill('#password', ACCOUNT.password);
    await page.click('button.login-submit');
    await page.goto(`${portal.url}/invoices/INV-1042/pay`);
    const out: Record<string, { x: number; y: number; width: number; height: number }> = {};
    for (const [name, selector] of Object.entries({ name: '#card-name', captcha: '#not-a-robot', submit: '#pay-now' })) out[name] = (await page.locator(selector).boundingBox())!;
    return out;
  } finally {
    await context.close();
  }
}

async function startPayRun(viewport: { width: number; height: number }): Promise<{ portal: Portal; handle: DebuggerHandle; page: UiPage; rects: Awaited<ReturnType<typeof payPageRects>>; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'dbg-'));
  const portal = await startPortal();
  const rects = await payPageRects(portal, viewport);
  portal.reset();
  const handle = await startDebugger({ cwd: dir, script: join(root, 'examples', 'pay-invoice.ts'), port: 0, env: { PORTAL_URL: portal.url, VIEWPORT: `${viewport.width}x${viewport.height}` } });
  const page = await browser.newPage({ viewport: { width: 1500, height: 880 } });
  await page.goto(handle.url);
  await until(page, 'the UI to connect', (state) => state.connected);
  await page.locator('.controls .btn-primary:not([disabled])').waitFor();
  return { portal, handle, page, rects, dir };
}

test('takeover: a CAPTCHA and a high-risk step wait for a human, who acts through the live view', async () => {
  const viewport = { width: 1024, height: 640 };
  const { portal, handle, page, rects, dir } = await startPayRun(viewport);
  try {
    await page.keyboard.press('r');

    // ---- gate 1: the CAPTCHA. The engine stops and says what it will do next.
    const gate = await until(page, 'the CAPTCHA gate', (state) => state.state === 'awaiting-human');
    assert.deepEqual(gate.frameMeta && { w: gate.frameMeta.deviceWidth, h: gate.frameMeta.deviceHeight }, { w: 1024, h: 640 }, 'frames carry the real viewport size');
    assert.match(await page.locator('.banner-next').innerText(), /^Next: fill "Cardholder name" with Robin Castell$/);
    assert.match(await page.locator('.banner-why').innerText(), /CAPTCHA/);
    assert.equal(await page.locator('.step.is-gated .note-human').innerText(), 'Waiting for you');
    assert.equal(await page.locator('.status').first().innerText(), 'Waiting for you');

    // The overlay box sits on the element, scaled from frame metadata (non-default viewport).
    const box = (await page.locator('.box.is-gated').boundingBox())!;
    const expected = await toScreen(page, rects.name!.x, rects.name!.y);
    assert.ok(Math.abs(box.x + 3 + 1.5 - expected.x) < 3 && Math.abs(box.y + 3 + 1.5 - expected.y) < 3, `overlay at ${box.x},${box.y}, element at ${expected.x},${expected.y}`);
    assert.ok(Math.abs(box.width - 6 - 3 - rects.name!.width * expected.scale) < 4, 'overlay width follows the frame scale');

    // While it waits, the engine does not act.
    const before = portal.log().length;
    await page.waitForTimeout(600);
    assert.equal(portal.log().length, before);
    assert.equal(portal.log().filter((entry) => entry.type === 'captcha').length, 0);

    // The human solves the CAPTCHA by clicking in the live view. Measure input → next frame.
    const captcha = await toScreen(page, rects.captcha!.x + rects.captcha!.width / 2, rects.captcha!.y + rects.captcha!.height / 2);
    const framesBefore = (await snapshot(page)).frames;
    const clicked = Date.now();
    await page.mouse.click(captcha.x, captcha.y);
    await until(page, 'a frame after the click', (state) => state.frames > framesBefore, 5000);
    const latency = Date.now() - clicked;
    console.log(`input → updated frame: ${latency} ms (includes test polling of up to 40 ms)`);
    const deadline = Date.now() + 5000;
    while (portal.log().filter((entry) => entry.type === 'captcha').length === 0 && Date.now() < deadline) await page.waitForTimeout(30);
    assert.equal(portal.log().filter((entry) => entry.type === 'captcha').length, 1, 'the click reached the page');

    await page.getByRole('button', { name: 'Hand Back' }).first().click();

    // ---- gate 2: the author marked "Submit payment" as high risk.
    const second = await until(page, 'the payment gate', (state) => state.state === 'awaiting-human' && /Submit payment/.test(state.detail ?? ''));
    assert.equal(second.detail, 'Next: click "Submit payment"');
    assert.equal(portal.log().filter((entry) => entry.type === 'payment').length, 0, 'nothing was submitted without approval');
    assert.deepEqual(second.steps.slice(-5, -1).map((step) => step.status), ['passed', 'passed', 'passed', 'passed'], 'the fields were filled after the hand back');

    // The human changes a field with the keyboard and submits the form themselves.
    const field = await toScreen(page, rects.name!.x + 40, rects.name!.y + rects.name!.height / 2);
    await page.mouse.click(field.x, field.y);
    await page.keyboard.press('Control+a');
    await page.keyboard.type('Human Typed', { delay: 15 });
    const submit = await toScreen(page, rects.submit!.x + rects.submit!.width / 2, rects.submit!.y + rects.submit!.height / 2);
    await page.mouse.click(submit.x, submit.y);
    const paidBy = Date.now() + 8000;
    while (portal.log().filter((entry) => entry.type === 'payment').length === 0 && Date.now() < paidBy) await page.waitForTimeout(30);
    assert.deepEqual(portal.recordedPayments().map((payment) => ({ name: payment.cardName, last4: payment.last4 })), [{ name: 'Human Typed', last4: '4242' }], 'keyboard and mouse input reached the page');

    // Hand Back: the post-condition already holds, so the step is marked as done by the human.
    await page.locator('.frame canvas').evaluate((canvas: HTMLElement) => canvas.blur());
    await page.keyboard.press('h');
    const done = await until(page, 'the run to finish', (state) => state.finished !== null);
    assert.equal(done.finished!.status, 'passed');
    assert.equal(done.steps.at(-1)!.status, 'human');
    assert.equal(portal.log().filter((entry) => entry.type === 'payment').length, 1, 'the engine did not submit a second time');

    // Secrets: the card number and the security code are in no event and no output line.
    await until(page, 'the script to exit', (state) => !state.running);
    const everything = await page.evaluate(() => JSON.stringify((window as unknown as { __debuggerState(): any }).__debuggerState().events) + JSON.stringify((window as unknown as { __debuggerState(): any }).__debuggerState().stdio));
    assert.ok(!everything.includes('4242 4242') && !everything.includes('"123"'));
    const trace = readFileSync(join(dir, '.selfheal', 'traces', (await import('node:fs')).readdirSync(join(dir, '.selfheal', 'traces')).find((name) => name.includes('pay-invoice'))!, 'events.jsonl'), 'utf8');
    assert.ok(!trace.includes('4242 4242'));
  } finally {
    await page.close();
    await handle.close();
    await portal.stop();
  }
});

test('controls: pause, manual takeover, skip at a gate, abort', async () => {
  const { portal, handle, page } = await startPayRun({ width: 1280, height: 720 });
  try {
    await page.keyboard.press('r');
    await until(page, 'the run to start', (state) => state.steps.length >= 1 && state.engine);

    // Pause takes effect at the next step boundary; resume continues.
    await page.keyboard.press('p');
    const paused = await until(page, 'paused', (state) => state.state === 'paused');
    const count = paused.steps.length;
    await page.waitForTimeout(500);
    assert.equal((await snapshot(page)).steps.length, count, 'no step starts while paused');

    // Take over from the paused state: the human has control, the engine still does nothing.
    await page.keyboard.press('t');
    await until(page, 'manual control', (state) => state.state === 'human-control');
    assert.equal(await page.locator('.banner-kicker').innerText(), 'YOU HAVE CONTROL');
    await page.locator('.frame canvas').evaluate((canvas: HTMLElement) => canvas.blur());
    await page.keyboard.press('h');

    // The run continues to the CAPTCHA gate. Skip the gated step.
    await until(page, 'the CAPTCHA gate', (state) => state.state === 'awaiting-human', 60000);
    await page.getByRole('button', { name: 'Skip step' }).click();
    const afterSkip = await until(page, 'the payment gate', (state) => state.state === 'awaiting-human' && /Submit payment/.test(state.detail ?? ''), 60000);
    assert.equal(afterSkip.steps.find((step) => step.intent === 'Cardholder name field')!.status, 'skipped');

    // Abort ends the run without performing the gated step.
    await page.getByRole('button', { name: 'Abort' }).click();
    const done = await until(page, 'the run to end', (state) => state.finished !== null);
    assert.equal(done.finished!.status, 'aborted');
    assert.equal(portal.log().filter((entry) => entry.type.startsWith('payment')).length, 0);
    await until(page, 'the script to exit', (state) => !state.running);
  } finally {
    await page.close();
    await handle.close();
    await portal.stop();
  }
});
