// Milestone 0 environment check. Run: node scripts/env-check.ts
// Verifies: Chromium launches under Playwright, a screenshot is saved, a CDP screencast
// delivers frames, fonts render, and (when GEMINI_API_KEY is set) one real Gemini call succeeds.
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const outDir = join(process.cwd(), '.chaos', 'env-check');
mkdirSync(outDir, { recursive: true });
const executablePath = process.env.SELFHEAL_CHROMIUM_PATH || process.env.CHROMIUM_PATH || undefined;
const extraArgs = (process.env.SELFHEAL_CHROMIUM_ARGS || '').split(' ').filter(Boolean);

const results: Array<{ check: string; ok: boolean; detail: string }> = [];
const record = (check: string, ok: boolean, detail: string) => {
  results.push({ check, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}  ${detail}`);
};

let browser;
try {
  const t0 = Date.now();
  browser = await chromium.launch({ executablePath, args: extraArgs });
  record('chromium launches under Playwright', true, `version ${browser.version()} in ${Date.now() - t0} ms (executablePath=${executablePath ?? 'playwright default'})`);
} catch (err) {
  record('chromium launches under Playwright', false, String(err).split('\n')[0] ?? '');
}

if (browser) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 640 } });
  const page = await context.newPage();
  await page.setContent(`<!doctype html><html><body style="font-family:sans-serif;margin:40px">
    <h1 id="t">Environment check</h1><p>The quick brown fox jumps over the lazy dog 0123456789</p>
    <button id="b" onclick="document.getElementById('t').textContent='Clicked '+Date.now()">Click me</button></body></html>`);

  const shot = join(outDir, 'screenshot.png');
  await page.screenshot({ path: shot });
  record('screenshot saved', statSync(shot).size > 2000, `${shot} (${statSync(shot).size} bytes)`);

  // Font check: if no font is installed every glyph has the same fallback box width.
  const widths = await page.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d')!;
    c.font = '20px sans-serif';
    return ['i', 'W', 'm', '1'].map((ch) => c.measureText(ch).width);
  });
  record('fonts render distinct glyphs', new Set(widths).size > 1, `glyph widths ${widths.map((w) => w.toFixed(1)).join(', ')}`);

  const cdp = await context.newCDPSession(page);
  let frames = 0;
  let firstFrameBytes = 0;
  let meta: unknown;
  cdp.on('Page.screencastFrame', (ev) => {
    frames++;
    if (frames === 1) {
      firstFrameBytes = Buffer.from(ev.data, 'base64').length;
      meta = ev.metadata;
      writeFileSync(join(outDir, 'screencast-frame.jpg'), Buffer.from(ev.data, 'base64'));
    }
    void cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId });
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 1 });
  for (let i = 0; i < 5; i++) {
    await page.click('#b');
    await page.waitForTimeout(120);
  }
  await cdp.send('Page.stopScreencast');
  record('CDP screencast delivers frames', frames >= 2, `${frames} frames, first ${firstFrameBytes} bytes, metadata ${JSON.stringify(meta)}`);

  const ax = await cdp.send('Accessibility.getFullAXTree');
  const named = ax.nodes.filter((n) => n.role?.value === 'button' && n.name?.value === 'Click me');
  record('CDP accessibility tree maps to DOM', named.length === 1 && typeof named[0]?.backendDOMNodeId === 'number', `${ax.nodes.length} nodes, button backendDOMNodeId=${named[0]?.backendDOMNodeId}`);

  const snap = await cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: ['display', 'visibility'], includePaintOrder: true, includeDOMRects: true });
  record('CDP DOMSnapshot works', snap.documents.length >= 1, `${snap.documents[0]?.nodes.backendNodeId?.length ?? 0} DOM nodes, ${snap.strings.length} strings`);

  await browser.close();
}

const key = process.env.GEMINI_API_KEY;
if (!key) {
  record('one real Gemini call succeeds', false, 'GEMINI_API_KEY is not set: live healing cannot be verified');
} else {
  try {
    const { geminiSmokeTest } = await import('../packages/core/dist/providers/gemini.js');
    const r = await geminiSmokeTest({ apiKey: key });
    record('one real Gemini call succeeds', r.ok, r.detail);
  } catch (err) {
    record('one real Gemini call succeeds', false, String(err).split('\n')[0] ?? '');
  }
}

writeFileSync(join(outDir, 'result.json'), JSON.stringify(results, null, 2));
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
