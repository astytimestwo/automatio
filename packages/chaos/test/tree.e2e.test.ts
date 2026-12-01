// What the model is shown: the pruned element list built from a real page.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromiumLaunchOptions } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { buildTree, captureRaw } from 'selfheal/testing';

type Browser = Awaited<ReturnType<typeof chromium.launch>>;
let browser: Browser;
before(async () => {
  browser = await chromium.launch(chromiumLaunchOptions());
});
after(async () => {
  await browser?.close();
});

const HTML = `<!doctype html><html><head><style>
  th { text-transform: uppercase }
  .layer { position: fixed; right: 10px; bottom: 10px; width: 200px; padding: 10px; background: #eee }
</style></head><body>
  <nav aria-label="Main"><a href="/invoices">Invoices</a><a href="/settings">Settings</a></nav>
  <main>
    <h1>Invoice INV-1042</h1>
    <button type="button">Export Invoice</button>
    <button type="button" disabled>Archive</button>
    <button type="button" style="display:none">Hidden button</button>
    <div onclick="void 0" style="cursor:pointer;width:120px">Custom control</div>
    <form>
      <label for="email">Work email</label><input id="email" value="TYPED-VALUE-9911">
      <label for="pw">Password</label><input id="pw" type="password" value="hunter2-secret">
      <div id="notes" class="private">Customer note: allergic to invoices</div>
    </form>
    <table><thead><tr><th>Invoice</th><th>Amount</th></tr></thead><tbody>
      <tr><td><a href="/invoices/INV-1042">INV-1042</a></td><td>$4,820.00</td></tr>
      <tr><td><a href="/invoices/INV-1041">INV-1041</a></td><td>$5,840.00</td></tr>
    </tbody></table>
  </main>
  <div class="layer"><p>We use cookies.</p><button type="button">Reject</button></div>
</body></html>`;

async function capture(mode: 'target' | 'extract', options: { maxChars?: number; redactSelector?: string } = {}) {
  const context = await browser.newContext({ viewport: { width: 900, height: 600 } });
  try {
    const page = await context.newPage();
    await page.setContent(HTML);
    const before = await page.content();
    const cdp = await context.newCDPSession(page);
    const raw = await captureRaw({ send: (method, params) => cdp.send(method as never, params as never) as Promise<never>, on: () => undefined, off: () => undefined, detach: () => cdp.detach() });
    const redact = new Set<number>();
    if (options.redactSelector) {
      const { root } = await cdp.send('DOM.getDocument');
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: options.redactSelector });
      redact.add((await cdp.send('DOM.describeNode', { nodeId })).node.backendNodeId);
    }
    const tree = buildTree(raw, { mode, maxChars: options.maxChars ?? 9000, maxRefs: 220, redact, scrub: (text) => text.split('allergic').join('••••••'), notes: new Map() });
    assert.equal(await page.content(), before, 'capturing changes nothing in the page');
    return tree;
  } finally {
    await context.close();
  }
}

test('interactive elements get refs; structure and text give them context', async () => {
  const tree = await capture('target');
  const text = tree.text;
  assert.match(text, /navigation "Main"/);
  assert.match(text, /\[\d+\] link "Invoices" → \/invoices/);
  assert.match(text, /heading "Invoice INV-1042"/);
  assert.match(text, /\[\d+\] button "Export Invoice"/);
  assert.match(text, /\[\d+\] button "Archive" \(disabled\)/);
  assert.match(text, /\[\d+\] textbox "Work email"/);
  assert.match(text, /\[\d+\] clickable "Custom control"/, 'an element with a click handler and no role is still listed');
  assert.match(text, /floating layer \(fixed/, 'something floating above the page is marked as such');
  assert.match(text, /\[\d+\] button "Reject"/);
  // Refs are 1..n, each printed once, and every printed ref is known.
  const printed = [...text.matchAll(/^\s*\[(\d+)\]/gm)].map((match) => Number(match[1]));
  assert.deepEqual(printed, Array.from({ length: printed.length }, (_value, index) => index + 1));
  assert.deepEqual([...tree.refs.keys()].sort((a, b) => a - b), printed);
  for (const node of tree.refs.values()) assert.ok(node.backendId > 0);
});

test('field values, passwords and hidden elements never appear', async () => {
  const text = (await capture('target')).text;
  assert.ok(!text.includes('TYPED-VALUE-9911'), 'the value typed into a field is not in the list');
  assert.ok(!text.includes('hunter2-secret'));
  assert.ok(!text.includes('Hidden button'), 'an element that is not rendered is not listed');
  assert.ok(!text.includes('allergic'), 'registered secrets are scrubbed from page text');
});

test('a redacted element is dropped with everything inside it', async () => {
  const text = (await capture('target', { redactSelector: '#notes' })).text;
  assert.ok(!text.includes('Customer note'));
  assert.match(text, /textbox "Work email"/, 'its neighbours stay');
});

test('extract mode numbers cells and rows so that a list can be pointed at', async () => {
  const text = (await capture('extract')).text;
  assert.match(text, /\[\d+\] row\n\s+\[\d+\] columnheader "INVOICE"\n\s+\[\d+\] columnheader "AMOUNT"/, 'headers are listed once, as rendered');
  assert.match(text, /\[\d+\] row\n\s+\[\d+\] cell "INV-1042"\n\s+\[\d+\] link "INV-1042"/);
  assert.match(text, /\[\d+\] cell "\$4,820\.00"/);
});

test('the list is capped in size and says so', async () => {
  const tree = await capture('target', { maxChars: 400 });
  assert.ok(tree.text.length <= 400, `${tree.text.length} characters`);
  assert.equal(tree.truncated, true);
  const printed = [...tree.text.matchAll(/^\s*\[(\d+)\]/gm)].map((match) => Number(match[1]));
  assert.deepEqual([...tree.refs.keys()].sort((a, b) => a - b), printed, 'a ref that was cut from the text cannot be used in an answer');
});
