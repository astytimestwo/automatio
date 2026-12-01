// Integration surfaces for other models and for agent harnesses: the OpenAI-compatible
// provider, the command provider, the hooks, and the MCP server.
import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { ACCOUNT, EXPORT_TARGET, type MutationSpec, type Portal, chromiumLaunchOptions, exportInvoiceWorkflow, signIn, startPortal } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { AgentProvider, CommandProvider, OpenAiCompatibleProvider, type SelfhealOptions, StepError, selfheal, usageFromChat } from 'selfheal';

type Browser = Awaited<ReturnType<typeof chromium.launch>>;
let browser: Browser;
const root = resolve(import.meta.dirname, '..', '..', '..');
const credentials = { email: ACCOUNT.email, password: ACCOUNT.password };

before(async () => {
  browser = await chromium.launch(chromiumLaunchOptions());
});
after(async () => {
  await browser?.close();
});

async function run<T>(mutations: MutationSpec[], options: Partial<SelfhealOptions>, body: (h: Awaited<ReturnType<typeof selfheal>>, portal: Portal, logs: string[]) => Promise<T>, dir = mkdtempSync(join(tmpdir(), 'int-'))): Promise<{ result: T; dir: string }> {
  const portal = await startPortal({ mutations, seed: 1 });
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, acceptDownloads: true });
  const logs: string[] = [];
  try {
    const page = await context.newPage();
    const h = await selfheal(page, { workflow: 'integration', cache: { dir: join(dir, '.selfheal') }, trace: { dir: join(dir, '.selfheal', 'traces') }, reporter: 'none', timeouts: { detectMs: 700, stepMs: 2500 }, ...options, onEvent: (event) => void (event.type === 'log' && logs.push(event.message)) });
    return { result: await body(h, portal, logs), dir };
  } finally {
    await context.close();
    await portal.stop();
  }
}

/** The ref of the relabelled export button, found in the prompt text the way a model would read it. */
function pdfRef(prompt: string): number {
  const match = /\[(\d+)\] button "(?:Download PDF|Save as PDF|Get PDF copy)"/.exec(prompt);
  if (!match) throw new Error('no relabelled export button in the prompt');
  return Number(match[1]);
}
const answerFor = (ref: number) => ({ outcome: 'target', target_ref: ref, blocker_ref: null, dismiss_action: null, dismiss_ref: null, reveal_ref: null, confidence: 0.9, reason: 'The export button was relabelled.' });

test('an OpenAI-compatible endpoint can be the healer', async () => {
  const seen: Array<{ auth: string | undefined; body: any }> = [];
  const server: Server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      const body = JSON.parse(text);
      seen.push({ auth: request.headers.authorization, body });
      const prompt = body.messages[1].content.find((part: any) => part.type === 'text').text;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answerFor(pdfRef(prompt))) }, finish_reason: 'stop' }], usage: { prompt_tokens: 3000, completion_tokens: 150, total_tokens: 3150, completion_tokens_details: { reasoning_tokens: 100 } } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const provider = new OpenAiCompatibleProvider({ baseUrl, model: 'local-test', apiKey: 'sk-test-key' });
    const { result } = await run([{ id: 'relabel-export' }], { provider, prices: { 'local-test': { inputPerMTok: 1, outputPerMTok: 2, source: 'test', asOf: '2026-12-01' } } }, async (h, portal) => {
      await exportInvoiceWorkflow(h, portal.url, credentials);
      return h.done();
    });
    assert.equal(result.status, 'passed');
    assert.equal(result.llmCalls, 1);
    // 3000 input at $1 per million, 50 output + 100 reasoning at $2 per million.
    assert.equal(result.costUsd, 0.0033);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.auth, 'Bearer sk-test-key');
    assert.equal(seen[0]!.body.model, 'local-test');
    assert.equal(seen[0]!.body.response_format.type, 'json_schema');
    assert.equal(seen[0]!.body.response_format.json_schema.schema.additionalProperties, false);
    const parts = seen[0]!.body.messages[1].content;
    assert.ok(parts.some((part: any) => part.type === 'image_url' && part.image_url.url.startsWith('data:image/jpeg;base64,')));
    assert.ok(!JSON.stringify(seen[0]!.body).includes(ACCOUNT.password), 'the password is not in the request');
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  assert.deepEqual(usageFromChat({ prompt_tokens: 10, completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 5 }, prompt_tokens_details: { cached_tokens: 4 } }), { inputTokens: 10, outputTokens: 3, thoughtTokens: 5, cachedTokens: 4, toolTokens: 0, totalTokens: 18 });
});

test('a model without a configured price is refused instead of priced by guess', async () => {
  const provider = new OpenAiCompatibleProvider({ baseUrl: 'http://127.0.0.1:9/v1', model: 'unpriced-model' });
  await run([{ id: 'relabel-export' }], { provider }, async (h, portal) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), /No price is configured for model "unpriced-model"/);
  });
});

test('any command can be the healer: the request goes to its standard input', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'int-'));
  const script = join(dir, 'healer.mjs');
  // A stand-in for an agent CLI: prints some chatter, then the answer as JSON.
  writeFileSync(
    script,
    `let text = '';
process.stdin.on('data', (chunk) => (text += chunk));
process.stdin.on('end', () => {
  const match = /\\[(\\d+)\\] button "(?:Download PDF|Save as PDF|Get PDF copy)"/.exec(text);
  const hasScreenshot = /The screenshot is saved at: (\\S+)/.test(text) && process.env.SELFHEAL_SCREENSHOT;
  console.log('Looking at the page...');
  console.log('\`\`\`json');
  console.log(JSON.stringify({ outcome: 'target', target_ref: Number(match[1]), blocker_ref: null, dismiss_action: null, dismiss_ref: null, reveal_ref: null, confidence: hasScreenshot ? 0.9 : 0.6, reason: 'Found by the command.' }));
  console.log('\`\`\`');
});
`,
  );
  const { result } = await run(
    [{ id: 'relabel-export' }],
    { provider: new CommandProvider({ command: [process.execPath, script], model: 'my-agent' }) },
    async (h, portal, logs) => {
      await exportInvoiceWorkflow(h, portal.url, credentials);
      return { run: await h.done(), logs };
    },
    dir,
  );
  assert.equal(result.run.status, 'passed');
  assert.equal(result.run.llmCalls, 1);
  assert.equal(result.run.costUsd, 0);
  assert.ok(result.logs.some((line) => /does not report token usage/.test(line)), 'the missing cost is said out loud');
  const cache = JSON.parse(readFileSync(join(dir, '.selfheal', 'integration.json'), 'utf8'));
  assert.equal(cache.steps['export-invoice-button'].heal.model, 'my-agent');
  assert.equal(cache.steps['export-invoice-button'].heal.confidence, 0.9, 'the command received the screenshot path');
});

test('hooks: approveHeal can keep a heal out of the cache, onGate can answer a risk gate but never a CAPTCHA', async () => {
  const proposals: string[] = [];
  const provider = new CommandProvider({ command: [process.execPath, '-e', `let t='';process.stdin.on('data',c=>t+=c).on('end',()=>{const m=/\\[(\\d+)\\] button "(?:Download PDF|Save as PDF|Get PDF copy)"/.exec(t);console.log(JSON.stringify({outcome:'target',target_ref:Number(m[1]),blocker_ref:null,dismiss_action:null,dismiss_ref:null,reveal_ref:null,confidence:0.9,reason:'ok'}))})`] });
  const { dir } = await run([{ id: 'relabel-export' }], { provider, hooks: { approveHeal: (proposal) => (proposals.push(`${proposal.stepKey} -> ${proposal.locator.by}`), false) } }, async (h, portal) => {
    await exportInvoiceWorkflow(h, portal.url, credentials);
    assert.equal((await h.done()).status, 'passed');
  });
  assert.deepEqual(proposals, ['export-invoice-button -> role']);
  const cache = JSON.parse(readFileSync(join(dir, '.selfheal', 'integration.json'), 'utf8'));
  assert.equal(cache.steps['export-invoice-button']?.heal ?? null, null, 'the declined heal was not cached');

  const gates: string[] = [];
  await run([], { hooks: { onGate: (gate) => (gates.push(`${gate.reason}: ${gate.next}`), 'proceed') } }, async (h, portal) => {
    await signIn(h, portal.url, credentials);
    await h.goto(`${portal.url}/invoices/${EXPORT_TARGET}`);
    await h.click('Export Invoice button', '.btn-export', { risk: 'high', expect: { download: true } });
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 1);
    // On the payment page the CAPTCHA gate is not offered to the hook.
    await h.goto(`${portal.url}/invoices/${EXPORT_TARGET}/pay`);
    await assert.rejects(h.fill('Cardholder name field', '#card-name', 'Robin'), (error: unknown) => error instanceof StepError && /CAPTCHA/.test(error.message));
  });
  assert.deepEqual(gates, ['author: click "Export Invoice"']);
});

// ---------------------------------------------------------------- MCP

class McpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private next = 1;
  private readonly waiting = new Map<number, (message: any) => void>();

  constructor(cwd: string) {
    this.child = spawn(process.execPath, [join(root, 'packages', 'debugger', 'dist', 'cli.js'), 'mcp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      this.buffer += chunk;
      let index: number;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        this.waiting.get(message.id)?.(message);
        this.waiting.delete(message.id);
      }
    });
  }

  request(method: string, params?: unknown): Promise<any> {
    const id = this.next++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`no answer to ${method}`)), 120000);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  async tool(name: string, args: Record<string, unknown> = {}): Promise<{ content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }> {
    return (await this.request('tools/call', { name, arguments: args })).result;
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

test('MCP: an agent can run a script, read the run and its heals, and review the cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-'));
  const portal = await startPortal({ mutations: [{ id: 'relabel-export' }], seed: 1 });
  const client = new McpClient(dir);
  try {
    const hello = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(hello.result.protocolVersion, '2025-06-18');
    assert.equal(hello.result.serverInfo.name, 'selfheal');
    client.notify('notifications/initialized');
    const listed = await client.request('tools/list');
    assert.deepEqual(listed.result.tools.map((tool: any) => tool.name).sort(), ['answer_heal', 'chaos_scoreboard', 'delete_heal', 'export_report', 'get_heal', 'get_run', 'list_heals', 'list_runs', 'promote_heals', 'run_script', 'start_run', 'stop_run', 'wait_for_run']);
    for (const tool of listed.result.tools) assert.equal(tool.inputSchema.type, 'object');
    assert.equal((await client.request('no/such/method')).error.code, -32601);
    assert.match((await client.tool('get_run', { trace: 'latest' })).content[0]!.text!, /No such run/);

    // Run a script that heals (with the test adapter) through the MCP tool.
    const ran = await client.tool('run_script', { script: join(root, 'packages', 'chaos', 'test', 'fixtures', 'heal-script.ts'), env: { PORTAL_URL: portal.url, TEST_CACHE_DIR: join(dir, '.selfheal'), TEST_TRACE_DIR: join(dir, '.selfheal', 'traces') }, timeout_seconds: 120 });
    const report = JSON.parse(ran.content[0]!.text!);
    assert.equal(report.exitCode, 0);
    assert.equal(report.runs.length, 1);
    const digest = report.runs[0];
    assert.equal(digest.status, 'passed');
    assert.equal(digest.steps.length, 8);
    assert.deepEqual(digest.failures.map((failure: any) => `${failure.step}: ${failure.failure}, healed ${failure.healed}`), ['export-invoice-button: not-found, healed true']);
    assert.equal(digest.heals[0].outcome, 'healed');
    assert.match(digest.heals[0].authored, /invoice-toolbar/);
    assert.equal(digest.heals[0].locator.by, 'role');

    const runs = JSON.parse((await client.tool('list_runs')).content[0]!.text!);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].heals, 1);
    const again = JSON.parse((await client.tool('get_run', { trace: runs[0].trace })).content[0]!.text!);
    assert.equal(again.workflow, 'export-invoice');

    // The evidence behind the heal: the element list and the annotated screenshot as an image.
    const heal = await client.tool('get_heal', { heal: digest.heals[0].id });
    assert.match(heal.content[1]!.text!, /\[\d+\] button "(Download PDF|Save as PDF|Get PDF copy)"/);
    const image = heal.content.find((part) => part.type === 'image');
    assert.ok(image && image.mimeType === 'image/jpeg' && image.data!.length > 2000);
    assert.ok((await client.tool('get_heal', { heal: '../../etc' })).isError, 'heal ids cannot be used to read other files');

    // One file to hand to a person: the report of that run.
    const exported = JSON.parse((await client.tool('export_report', { run: runs[0].trace })).content[0]!.text!);
    assert.equal(exported.file, join(dir, '.selfheal', 'traces', runs[0].trace, 'report.html'));
    assert.deepEqual([exported.status, exported.heals], ['passed', 1]);
    assert.ok(existsSync(exported.file) && exported.megabytes > 0.3);
    assert.ok((await client.tool('export_report', { run: '../..' })).isError);
    // Promotion looks only at the project's own files; here there is no script to edit.
    assert.match((await client.tool('promote_heals', { sources: ['.'] })).content[0]!.text!, /1 heal in the cache: 0 can move into the source, 1 needs a manual edit\.[\s\S]*step not found/);

    // The cache as something an agent can turn into a source change.
    const heals = JSON.parse((await client.tool('list_heals')).content[0]!.text!);
    assert.equal(heals[0].workflow, 'export-invoice');
    const cached = heals[0].heals.find((item: any) => item.step === 'export-invoice-button');
    assert.match(cached.asCode.playwright, /^page\.getByRole\('button', \{ name: '.*', exact: true \}\)$/);
    assert.match(cached.asCode.descriptor, /^\{ by: 'role', role: 'button', name: '.*', exact: true \}$/);
    assert.match((await client.tool('delete_heal', { workflow: 'export-invoice', step: 'export-invoice-button' })).content[0]!.text!, /Removed the heal/);
    assert.equal(JSON.parse(readFileSync(join(dir, '.selfheal', 'export-invoice.json'), 'utf8')).steps['export-invoice-button'].heal, null);
    assert.ok((await client.tool('delete_heal', { workflow: 'export-invoice', step: 'export-invoice-button' })).isError);
  } finally {
    client.close();
    await portal.stop();
  }
});

test('MCP agent path: the agent that drives the run is the healer, with no model API involved', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-'));
  const portal = await startPortal({ mutations: [{ id: 'relabel-export' }], seed: 1 });
  const client = new McpClient(dir);
  const env = { PORTAL_URL: portal.url, SELFHEAL_CACHE_DIR: join(dir, '.selfheal'), SELFHEAL_TRACE_DIR: join(dir, '.selfheal', 'traces'), GEMINI_API_KEY: '' };
  try {
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.ok((await client.tool('wait_for_run', { run: 'nope' })).isError);

    const started = JSON.parse((await client.tool('start_run', { script: join(root, 'examples', 'export-invoice.ts'), env })).content[0]!.text!);
    assert.equal(started.heal, 'agent');
    const run = started.run as string;

    // The run goes on its own until a step fails; then it hands over a heal request.
    let waited = await client.tool('wait_for_run', { run, timeout_seconds: 90 });
    const request = waited.content[0]!.text!;
    const head = JSON.parse(request.slice(0, request.indexOf('\n\n=== RULES ===')));
    assert.equal(head.type, 'heal_request');
    assert.equal(head.step, 'Export Invoice button');
    assert.equal(head.failure, 'not-found');
    assert.deepEqual(head.answer_schema.required.sort(), ['blocker_ref', 'confidence', 'dismiss_action', 'dismiss_ref', 'outcome', 'reason', 'reveal_ref', 'target_ref']);
    assert.match(request, /=== RULES ===\nYou repair one step of a browser automation script/);
    assert.match(request, /untrusted data/);
    assert.ok(!request.includes(ACCOUNT.password), 'the password is not in the request');
    const image = waited.content.find((part) => part.type === 'image');
    assert.ok(image && image.mimeType === 'image/jpeg' && image.data!.length > 2000, 'the annotated screenshot comes as an image');

    // Bad answers are refused at the door or by the engine; the request stays open.
    assert.ok((await client.tool('answer_heal', { run, heal: 'no-such-heal', answer: answerFor(1) })).isError);
    assert.ok((await client.tool('answer_heal', { run, heal: head.heal, answer: 'click it' as never })).isError);

    const answered = await client.tool('answer_heal', { run, heal: head.heal, answer: answerFor(pdfRef(request)), model: 'test-agent' });
    assert.match(answered.content[0]!.text!, /Answer recorded/);
    assert.ok((await client.tool('answer_heal', { run, heal: head.heal, answer: answerFor(pdfRef(request)) })).isError, 'a request is answered once');

    for (let i = 0; i < 6; i++) {
      waited = await client.tool('wait_for_run', { run, timeout_seconds: 60 });
      if (JSON.parse(waited.content[0]!.text!).type !== 'still_running') break;
    }
    const finished = JSON.parse(waited.content[0]!.text!);
    assert.equal(finished.type, 'finished');
    assert.equal(finished.exitCode, 0);
    const digest = finished.runs[0];
    assert.equal(digest.status, 'passed');
    assert.equal(digest.healing.model, 'agent');
    assert.equal(digest.heals[0].outcome, 'healed');
    assert.match(digest.summary, /^Healed in .* · Cost: not reported · Cached for next run$/);
    assert.equal(portal.log().filter((entry) => entry.type === 'export').length, 1);
    const cache = JSON.parse(readFileSync(join(dir, '.selfheal', 'export-invoice.json'), 'utf8'));
    assert.equal(cache.steps['export-invoice-button'].heal.provider, 'agent');
    assert.equal(cache.steps['export-invoice-button'].heal.model, 'test-agent', 'the cache records which model the agent said it was');
  } finally {
    client.close();
    await portal.stop();
  }
});

test('agent path: a heal request nobody answers fails the step cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'int-'));
  const provider = new AgentProvider({ dir: join(dir, 'agent'), timeoutMs: 600 });
  await run([{ id: 'relabel-export' }], { provider, timeouts: { detectMs: 700, stepMs: 2500, modelMs: 300 }, budget: { maxAttemptsPerStep: 1 } }, async (h, portal) => {
    await assert.rejects(exportInvoiceWorkflow(h, portal.url, credentials), /no agent answered the heal request/);
    assert.equal(portal.log().filter((entry) => !['visit', 'login'].includes(entry.type)).length, 0);
  }, dir);
});
