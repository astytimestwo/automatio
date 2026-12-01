import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { BRAND, CacheFile, Scoreboard, envName, stableStringify } from '@selfheal/protocol';
import { answerHeal, describeRequest, resolveRunDir, startAgentRun, stopRun, waitForRun } from './agent-runs.ts';
import { digestRun, listTraceDirs, locatorAsCode, readTraceEvents } from './traces.ts';

/**
 * A Model Context Protocol server over standard input and output, so that an AI
 * coding agent (any harness that speaks MCP) can work with the tool the way a
 * person works with the debugger: run a script, see which step failed and why,
 * read what a heal changed, and turn a cached heal into a source change.
 *
 * It is deliberately read-mostly. The tools that change anything are `run_script`
 * and `start_run` (run a script the agent names, as the user would), `delete_heal`
 * (removes one entry from the cache file), `promote_heals` with `write: true`
 * (edits the script source; without that flag it only returns a diff) and
 * `export_report` (writes one HTML file into the run's trace directory).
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

  const runDir = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? resolveRunDir(cwd, value) : null);

  return [
    {
      name: 'start_run',
      description: `Start a browser automation script that uses ${BRAND.name}, with YOU as the healer. No model API key is needed. The script runs in the background; this returns at once with a run id. Then call wait_for_run. When a step fails because the page changed, wait_for_run hands you a heal request (the step, what went wrong, a numbered list of the page's elements and a screenshot); you answer it with answer_heal by pointing at element numbers, and the engine validates your answer by performing the step. Repeat wait_for_run until it reports the run as finished.`,
      inputSchema: {
        type: 'object',
        properties: {
          script: { type: 'string', description: 'Path to the script, relative to the working directory or absolute.' },
          args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the script.' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables for the script.' },
          heal: { type: 'string', enum: ['agent', 'configured', 'off'], description: '"agent" (default): heal requests come to you. "configured": the script uses whatever model provider its environment sets up. "off": no healing.' },
          answer_timeout_seconds: { type: 'number', description: 'How long the run waits for each of your answers before the step fails. Default 300.' },
        },
        required: ['script'],
        additionalProperties: false,
      },
      run(args) {
        const script = resolve(cwd, String(args.script ?? ''));
        if (!existsSync(script)) return failure(`No such script: ${script}`);
        const heal = args.heal === 'configured' || args.heal === 'off' ? args.heal : 'agent';
        const { info } = startAgentRun({ cwd, script, args: ((args.args as unknown[] | undefined) ?? []).map(String), env: (args.env && typeof args.env === 'object' ? args.env : {}) as Record<string, string>, traceRoots, heal, timeoutMs: args.answer_timeout_seconds ? Math.max(10, Number(args.answer_timeout_seconds)) * 1000 : undefined });
        return text({ run: info.id, script: info.script, heal, next: `Call wait_for_run with run "${info.id}".` });
      },
    },
    {
      name: 'wait_for_run',
      description: 'Wait for a run started with start_run. Returns one of: a heal request for you to answer (type "heal_request", with the rules, the step, the numbered element list and the annotated screenshot); the final result (type "finished": every step, failure and heal, and the script\'s output); or type "still_running" if nothing happened within the timeout, in which case call it again.',
      inputSchema: {
        type: 'object',
        properties: { run: { type: 'string', description: 'Run id from start_run.' }, timeout_seconds: { type: 'number', description: 'How long to wait. Default 45.' }, include_screenshot: { type: 'boolean', description: 'Attach the screenshot of a heal request as an image. Default true.' } },
        required: ['run'],
        additionalProperties: false,
      },
      async run(args) {
        const dir = runDir(args.run);
        if (!dir) return failure('No such run.');
        const result = await waitForRun(dir, Math.max(1, Math.min(600, Number(args.timeout_seconds ?? 45))) * 1000);
        if (result.type === 'heal_request') {
          const content: ToolContent[] = [{ type: 'text', text: describeRequest(String(args.run), result.request) }];
          if (result.screenshot && args.include_screenshot !== false) content.push({ type: 'image', data: readFileSync(result.screenshot).toString('base64'), mimeType: 'image/jpeg' });
          return { content };
        }
        if (result.type === 'finished') return text({ type: 'finished', exitCode: result.exit?.code ?? null, runs: result.runs, outputTail: result.output });
        return text({ type: 'still_running', outputTail: result.output, next: 'Call wait_for_run again.' });
      },
    },
    {
      name: 'answer_heal',
      description: 'Answer a heal request from wait_for_run. You point at numbered elements; you never write a selector. Use only numbers from the element list. If no element does the job the step describes, answer with outcome "absent": that is a correct and valued answer, and a wrong click on a live site is worse than a failed run. The engine builds the locator itself, performs the step, checks its post-condition, and only then caches the result. Call wait_for_run afterwards to see what happened.',
      inputSchema: {
        type: 'object',
        properties: {
          run: { type: 'string', description: 'Run id.' },
          heal: { type: 'string', description: 'Heal id from the heal request.' },
          answer: { type: 'object', description: 'The answer object. It must fit the answer_schema given in the heal request, for example { "outcome": "target", "target_ref": 12, "blocker_ref": null, "dismiss_action": null, "dismiss_ref": null, "reveal_ref": null, "confidence": 0.9, "reason": "…" }.' },
          model: { type: 'string', description: 'The model you are, e.g. "claude-sonnet-5-5 in Claude Code". Recorded with the heal.' },
        },
        required: ['run', 'heal', 'answer'],
        additionalProperties: false,
      },
      run(args) {
        const dir = runDir(args.run);
        if (!dir) return failure('No such run.');
        const result = answerHeal(dir, String(args.heal ?? ''), args.answer, typeof args.model === 'string' ? args.model : undefined);
        return result.ok ? text(`${result.message} Call wait_for_run again.`) : failure(result.message);
      },
    },
    {
      name: 'stop_run',
      description: 'Stop a run started with start_run.',
      inputSchema: { type: 'object', properties: { run: { type: 'string' } }, required: ['run'], additionalProperties: false },
      run(args) {
        const dir = runDir(args.run);
        if (!dir) return failure('No such run.');
        return text(stopRun(dir) ? 'Stop signal sent.' : 'The run is not running.');
      },
    },
    {
      name: 'run_script',
      description: `Run a browser automation script that uses ${BRAND.name} to the end and return what happened: every step with its status, which step failed and why, every heal, and the cost. Healing here is done by whatever model provider the script's environment configures (or not at all); to heal failing steps yourself, use start_run instead. The script runs unattended: a step that needs a human (a CAPTCHA, a high-risk action) fails with a clear message.`,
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
      name: 'export_report',
      description: 'Write one self-contained HTML report for a saved run (steps, heals with screenshots and checks, output, scrubbable replay). The file opens from disk without a server and loads nothing from the network. Returns its path, to hand to the user or attach to a CI job.',
      inputSchema: {
        type: 'object',
        properties: {
          run: { type: 'string', description: 'Run id, as shown by list_runs. Default: the latest run.' },
          max_frames: { type: 'integer', minimum: 1, description: 'Upper limit on embedded screencast frames. Default 200.' },
        },
        additionalProperties: false,
      },
      async run(args) {
        const { writeReport } = await import('./report.ts');
        const dirs = listTraceDirs(traceRoots);
        const dir = args.run === undefined ? dirs[0] : dirs.find((candidate) => basename(candidate) === String(args.run));
        if (!dir) return failure(args.run === undefined ? 'No saved runs yet.' : `No run "${String(args.run)}".`);
        try {
          const result = writeReport({ traceDir: dir, maxFrames: typeof args.max_frames === 'number' ? args.max_frames : undefined });
          return text({ file: result.file, status: result.status, heals: result.heals, frames: result.frames, megabytes: Number((result.bytes / 1024 / 1024).toFixed(2)), note: 'The report contains screenshots of the pages the run visited.' });
        } catch (error) {
          return failure(String(error instanceof Error ? error.message : error));
        }
      },
    },
    {
      name: 'promote_heals',
      description:
        'Move cached heals into the script source: replaces each broken selector in the script with its healed locator. Returns a unified diff and a list of heals that need a manual edit. Nothing is changed unless "write" is true; with it the source files are edited and the promoted heals are cleared from the cache. Show the diff to the user before writing.',
      inputSchema: {
        type: 'object',
        properties: {
          sources: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Script files or directories to look in, relative to the project.' },
          write: { type: 'boolean', description: 'Apply the diff. Default false: only show it.' },
          include_fragile: { type: 'boolean', description: 'Also promote locators marked fragile. Default false.' },
        },
        required: ['sources'],
        additionalProperties: false,
      },
      async run(args) {
        const { describePromotion, promote } = await import('./promote.ts');
        const sources = Array.isArray(args.sources) ? args.sources.map(String) : [];
        if (sources.length === 0) return failure('Give at least one script file or directory in "sources".');
        for (const source of sources) {
          const path = resolve(cwd, source);
          if (path !== cwd && !path.startsWith(cwd + sep)) return failure(`"${source}" is outside the project.`);
        }
        try {
          const result = promote({ cwd, sources, caches: cacheDirs, includeFragile: args.include_fragile === true, write: args.write === true });
          return text(describePromotion(result, { cwd }));
        } catch (error) {
          return failure(String(error instanceof Error ? error.message : error));
        }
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
          send({ id, result: { protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: BRAND.name, version: '0.1.0' }, instructions: `Tools for ${BRAND.name}, a self-healing browser automation library. To run a script and heal its failing steps yourself: start_run, then wait_for_run in a loop, answering each heal request with answer_heal. To inspect afterwards: get_run for failures and heals, get_heal for the evidence behind one heal, list_heals to review what is cached and move it into the script.` } });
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
