import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { BRAND, CacheFile, Scoreboard, envName, stableStringify } from '@selfheal/protocol';
import { digestRun, listTraceDirs, locatorAsCode, readTraceEvents } from './traces.ts';

/**
 * A Model Context Protocol server over standard input and output, so that an AI
 * coding agent (any harness that speaks MCP) can work with the tool the way a
 * person works with the debugger: run a script, see which step failed and why,
 * read what a heal changed, and turn a cached heal into a source change.
 *
 * It is deliberately read-mostly. The two tools that change anything are
 * `run_script` (runs a script the agent names, as the user would) and
 * `delete_heal` (removes one entry from the cache file).
 *
 * The protocol is JSON-RPC 2.0, one message per line. It is implemented here
 * directly: the server needs four methods, not an SDK.
 */
interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>): Promise<ToolResult> | ToolResult;
}

type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const text = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const failure = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

export interface McpOptions {
  cwd: string;
  traceRoots?: string[];
  cacheDirs?: string[];
}

export function createTools(options: McpOptions): ToolDefinition[] {
  const cwd = resolve(options.cwd);
  const traceRoots = (options.traceRoots ?? [join(cwd, BRAND.dir, 'traces')]).map((dir) => resolve(dir));
  const cacheDirs = (options.cacheDirs ?? [join(cwd, BRAND.dir)]).map((dir) => resolve(dir));

  const findTrace = (name: unknown): string | null => {
    const dirs = listTraceDirs(traceRoots);
    if (name === undefined || name === null || name === '' || name === 'latest') return dirs[0] ?? null;
    return dirs.find((dir) => basename(dir) === String(name)) ?? null;
  };
  const cacheFiles = (): string[] => {
    const files: string[] = [];
    for (const dir of cacheDirs) {
      try {
        for (const name of readdirSync(dir)) if (name.endsWith('.json')) files.push(join(dir, name));
      } catch {
        // No cache directory yet.
      }
    }
    return files.sort();
  };
  const readCache = (file: string) => {
    try {
      const parsed = CacheFile.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  return [
    {
      name: 'run_script',
      description: `Run a browser automation script that uses ${BRAND.name} and return what happened: every step with its status, which step failed and why, every heal with the old selector, the new locator and the model's reason, and the cost. Use this to reproduce a failure or to check a fix. The script runs unattended: a step that needs a human (a CAPTCHA, a high-risk action) fails with a clear message.`,
      inputSchema: {
        type: 'object',
        properties: {
          script: { type: 'string', description: 'Path to the script, relative to the working directory or absolute.' },
          args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the script.' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: `Extra environment variables, e.g. { "${envName('HEAL')}": "off" } to run without healing.` },
          timeout_seconds: { type: 'number', description: 'Kill the script after this long. Default 300.' },
        },
        required: ['script'],
        additionalProperties: false,
      },
      async run(args) {
        const script = resolve(cwd, String(args.script ?? ''));
        if (!existsSync(script)) return failure(`No such script: ${script}`);
        const before = new Set(listTraceDirs(traceRoots));
        const timeoutMs = Math.max(5, Number(args.timeout_seconds ?? 300)) * 1000;
        const extraEnv = (args.env && typeof args.env === 'object' ? args.env : {}) as Record<string, string>;
        const result = await new Promise<{ code: number | null; timedOut: boolean; output: string }>((done) => {
          const child = spawn(process.execPath, [script, ...((args.args as string[] | undefined) ?? []).map(String)], { cwd, env: { ...process.env, ...extraEnv, NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
          let output = '';
          let timedOut = false;
          const collect = (chunk: Buffer) => {
            output = (output + chunk.toString('utf8')).slice(-6000);
          };
          child.stdout.on('data', collect);
          child.stderr.on('data', collect);
          const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, timeoutMs);
          child.on('close', (code) => {
            clearTimeout(timer);
            done({ code, timedOut, output });
          });
          child.on('error', (error) => {
            clearTimeout(timer);
            done({ code: null, timedOut, output: `${output}\n${error.message}` });
          });
        });
        const created = listTraceDirs(traceRoots).filter((dir) => !before.has(dir));
        const runs = created.map((dir) => digestRun(dir));
        return text({
          exitCode: result.code,
          timedOut: result.timedOut,
          runs,
          note: runs.length === 0 ? `No trace was written under ${traceRoots.join(', ')}. The script may not use ${BRAND.name}, may have tracing turned off, or may write its trace elsewhere.` : undefined,
          outputTail: result.output.split('\n').slice(-40).join('\n'),
        });
      },
    },
    {
      name: 'list_runs',
      description: 'List saved runs (traces), newest first, with status, number of heals and cost.',
      inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'How many to return. Default 20.' } }, additionalProperties: false },
      run(args) {
        const dirs = listTraceDirs(traceRoots).slice(0, Math.max(1, Number(args.limit ?? 20)));
        return text(
          dirs.map((dir) => {
            const digest = digestRun(dir);
            return { trace: digest.trace, workflow: digest.workflow, status: digest.status, startedAt: digest.startedAt, steps: digest.steps.length, failures: digest.failures.length, heals: digest.heals.length, costUsd: digest.costUsd, summary: digest.summary };
          }),
        );
      },
    },
    {
      name: 'get_run',
      description: 'Explain one saved run: its steps, the failures with their class (not-found, covered, ambiguous, post-condition and so on), every heal attempt and every gate. Pass trace "latest" for the most recent run.',
      inputSchema: { type: 'object', properties: { trace: { type: 'string', description: 'Trace id from list_runs, or "latest".' } }, additionalProperties: false },
      run(args) {
        const dir = findTrace(args.trace);
        if (!dir) return failure('No such run. Use list_runs to see what is saved.');
        return text(digestRun(dir));
      },
    },
    {
      name: 'get_heal',
      description: 'Show exactly what one heal attempt sent to the model and what came back: the element list, the annotated screenshot, the answer, the validation checks, tokens and cost. Use the heal id from get_run.',
      inputSchema: {
        type: 'object',
        properties: { trace: { type: 'string', description: 'Trace id, or "latest".' }, heal: { type: 'string', description: 'Heal id, e.g. "08-1".' }, include_screenshot: { type: 'boolean', description: 'Attach the screenshot as an image. Default true.' } },
        required: ['heal'],
        additionalProperties: false,
      },
      run(args) {
        const dir = findTrace(args.trace);
        if (!dir) return failure('No such run.');
        const heal = String(args.heal ?? '');
        if (!/^[\w-]+$/.test(heal)) return failure('Not a heal id.');
        const base = join(dir, 'heals', heal);
        if (!resolve(base).startsWith(resolve(dir) + sep) || !existsSync(base)) return failure(`No heal "${heal}" in this run.`);
        const read = (name: string) => (existsSync(join(base, name)) ? readFileSync(join(base, name), 'utf8') : '');
        const event = readTraceEvents(dir).find((item) => item.type === 'heal.finished' && item.healId === heal);
        const content: ToolContent[] = [
          { type: 'text', text: JSON.stringify({ result: event ?? null, context: read('context.json') ? JSON.parse(read('context.json')) : null, response: read('response.json') ? JSON.parse(read('response.json')) : null }, null, 2) },
          { type: 'text', text: `Element list sent to the model:\n${read('tree.txt').slice(0, 12000)}` },
        ];
        const shot = join(base, 'screenshot.jpg');
        if (args.include_screenshot !== false && existsSync(shot)) content.push({ type: 'image', data: readFileSync(shot).toString('base64'), mimeType: 'image/jpeg' });
        return { content };
      },
    },
    {
      name: 'list_heals',
      description: 'List the selector cache: every step whose selector was healed, with the selector written in the script, the locator now used, and that locator as code. Use it to review heals or to move a heal into the script: replace the old selector argument with the "descriptor" value, then delete the heal.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run() {
        const out = cacheFiles().flatMap((file) => {
          const cache = readCache(file);
          if (!cache) return [];
          const heals = Object.entries(cache.steps)
            .filter(([, entry]) => entry.heal !== null)
            .map(([key, entry]) => ({
              step: key,
              intent: entry.intent,
              action: entry.action,
              scope: entry.scope ?? null,
              authored: entry.authored,
              healed: entry.heal!.locator,
              asCode: locatorAsCode(entry.heal!.locator),
              fragile: entry.heal!.fragile ?? false,
              opensFirst: entry.heal!.reveal ?? [],
              model: entry.heal!.model,
              reason: entry.heal!.reason,
              costUsd: entry.heal!.costUsd,
              healedAt: entry.heal!.healedAt,
            }));
          return [{ file, workflow: cache.workflow, heals, blockerHandlers: cache.handlers.map((handler) => ({ id: handler.id, description: handler.description, trigger: handler.trigger, dismiss: handler.dismiss })) }];
        });
        return text(out.length > 0 ? out : `No selector cache under ${cacheDirs.join(', ')}.`);
      },
    },
    {
      name: 'delete_heal',
      description: 'Remove one healed locator from the selector cache, so the step falls back to the selector in the script. Do this after moving the heal into the script, or to reject a heal.',
      inputSchema: { type: 'object', properties: { workflow: { type: 'string', description: 'Workflow name, as shown by list_heals.' }, step: { type: 'string', description: 'Step key, as shown by list_heals.' } }, required: ['workflow', 'step'], additionalProperties: false },
      run(args) {
        const file = cacheFiles().find((candidate) => readCache(candidate)?.workflow === String(args.workflow));
        const cache = file ? readCache(file) : null;
        if (!file || !cache) return failure(`No cache file for workflow "${String(args.workflow)}".`);
        const entry = cache.steps[String(args.step)];
        if (!entry?.heal) return failure(`Step "${String(args.step)}" has no heal.`);
        entry.history.push({ at: new Date().toISOString(), event: 'deleted', from: null, to: entry.heal.locator, model: null, costUsd: null, note: 'removed through MCP' });
        entry.heal = null;
        const temp = `${file}.${process.pid}.tmp`;
        writeFileSync(temp, stableStringify(cache));
        renameSync(temp, file);
        return text(`Removed the heal for "${String(args.step)}" from ${file}.`);
      },
    },
    {
      name: 'chaos_scoreboard',
      description: 'Return the latest chaos-suite scoreboard, if one has been produced: healing success rate, false heals, recovery latency and cost per scenario.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run() {
        const file = join(cwd, 'results', 'scoreboard.json');
        if (!existsSync(file)) return text('No scoreboard yet. Run the chaos suite first.');
        const parsed = Scoreboard.safeParse(JSON.parse(readFileSync(file, 'utf8')));
        if (!parsed.success) return failure('results/scoreboard.json is not a valid scoreboard.');
        const board = parsed.data;
        return text({ measured: board.measured, model: board.model, prices: board.prices, startedAt: board.startedAt, aggregates: board.aggregates, failing: board.rows.filter((row) => row.cold && row.cold.status !== 'pass' && !(row.expected !== 'pass' && row.cold.status === 'clean-fail')).map((row) => ({ scenario: row.id, name: row.name, seed: row.seed, status: row.cold!.status, detail: row.cold!.error ?? row.cold!.groundTruth.detail })) });
      },
    },
  ];
}

/** Serves MCP on the given streams until the input closes. */
export function serveMcp(options: McpOptions, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const tools = createTools(options);
  const send = (message: Record<string, unknown>) => void output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  let pending: Promise<void> = Promise.resolve();

  const handle = async (line: string): Promise<void> => {
    if (line.trim() === '') return;
    let message: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null;
    try {
      switch (method) {
        case 'initialize': {
          const requested = String(params?.protocolVersion ?? '');
          send({ id, result: { protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: BRAND.name, version: '0.1.0' }, instructions: `Tools for ${BRAND.name}, a self-healing browser automation library. Typical flow: run_script, then get_run to see failures and heals, get_heal for the evidence behind one heal, list_heals to review what is cached.` } });
          return;
        }
        case 'ping':
          send({ id, result: {} });
          return;
        case 'tools/list':
          send({ id, result: { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })) } });
          return;
        case 'tools/call': {
          const tool = tools.find((candidate) => candidate.name === params?.name);
          if (!tool) {
            send({ id, error: { code: -32602, message: `Unknown tool: ${String(params?.name)}` } });
            return;
          }
          let result: ToolResult;
          try {
            result = await tool.run((params?.arguments as Record<string, unknown> | undefined) ?? {});
          } catch (error) {
            result = failure(String((error as Error).message ?? error));
          }
          send({ id, result });
          return;
        }
        case 'resources/list':
          send({ id, result: { resources: [] } });
          return;
        case 'prompts/list':
          send({ id, result: { prompts: [] } });
          return;
        default:
          // Notifications need no answer; unknown requests get an error.
          if (isRequest) send({ id, error: { code: -32601, message: `Method not found: ${String(method)}` } });
      }
    } catch (error) {
      if (isRequest) send({ id, error: { code: -32603, message: String((error as Error).message ?? error) } });
    }
  };

  return new Promise((done) => {
    lines.on('line', (line) => {
      pending = pending.then(() => handle(line));
    });
    lines.on('close', () => void pending.then(done));
  });
}
