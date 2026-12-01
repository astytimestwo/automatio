import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Usage, ZERO_USAGE, envName } from '@selfheal/protocol';
import { answerJsonSchema, buildUserText, parseAnswer, systemPrompt } from '../healer/prompt.ts';
import { type HealProvider, type HealRequest, type HealResult, ProviderError } from '../healer/provider.ts';

/**
 * A provider that hands the heal request to a command and reads the answer from its
 * output. It is the hook for anything that is not an HTTP model API: an agent CLI,
 * a company gateway script, a local model runner.
 *
 * The command receives the request on standard input and must print one JSON
 * object: the answer. With `input: 'prompt'` (default) standard input is a
 * plain-text prompt that any prompt-in, text-out tool understands; the screenshot
 * is saved to a temporary file whose path is given in the prompt and in the
 * `<PREFIX>_SCREENSHOT` environment variable. With `input: 'json'` standard input
 * is a JSON document with `system`, `user`, `schema`, `screenshot` (a path or
 * null) and `request`.
 *
 * The output may also be `{ "answer": {...}, "usage": {...} }` to report tokens.
 * When no usage is reported, cost is shown as $0 and the spend cap cannot apply;
 * the per-run heal limit still does.
 */
export interface CommandProviderOptions {
  /** Program and arguments, e.g. `['my-agent', '--print']`. */
  command: string[];
  input?: 'prompt' | 'json';
  name?: string;
  /** Label recorded in the cache as the model. */
  model?: string;
  env?: Record<string, string>;
  cwd?: string;
}

export class CommandProvider implements HealProvider {
  readonly name: string;
  readonly model: string;
  /** Costs cannot be computed unless the command reports usage. */
  readonly costReporting = 'none' as const;
  private readonly options: CommandProviderOptions;

  constructor(options: CommandProviderOptions) {
    if (options.command.length === 0) throw new Error('commandProvider needs a command');
    this.options = options;
    this.name = options.name ?? 'command';
    this.model = options.model ?? options.command[0]!;
  }

  async heal(request: HealRequest, callOptions: { timeoutMs: number }): Promise<HealResult> {
    const options = this.options;
    const dir = mkdtempSync(join(tmpdir(), 'heal-'));
    let screenshot: string | null = null;
    if (request.screenshot) {
      screenshot = join(dir, 'screenshot.jpg');
      writeFileSync(screenshot, request.screenshot.data);
    }
    const schema = answerJsonSchema(request);
    const system = systemPrompt(request);
    const user = buildUserText(request);
    const input =
      (options.input ?? 'prompt') === 'json'
        ? JSON.stringify({ system, user, schema, screenshot, request: { ...request, screenshot: undefined } })
        : `${system}\n\n${user}\n\n${screenshot ? `The screenshot is saved at: ${screenshot}\n\n` : ''}Answer with one JSON object that fits this JSON Schema, and nothing else:\n${JSON.stringify(schema)}\n`;

    const started = performance.now();
    try {
      const output = await new Promise<string>((resolve, reject) => {
        const [program, ...args] = options.command;
        const child = spawn(program!, args, { cwd: options.cwd, env: { ...process.env, ...options.env, ...(screenshot ? { [envName('SCREENSHOT')]: screenshot } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new ProviderError(`the provider command did not answer within ${callOptions.timeoutMs} ms`, true));
        }, callOptions.timeoutMs);
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk.slice(0, 2000)));
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(new ProviderError(`the provider command could not be started: ${error.message}`));
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve(stdout);
          else reject(new ProviderError(`the provider command exited with code ${code}: ${stderr.trim().split('\n').pop() ?? ''}`.slice(0, 300)));
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(input);
      });
      const latencyMs = Math.round(performance.now() - started);
      // Take the last JSON object in the output: tools often print a preamble.
      const text = output.trim();
      let candidate = text;
      const fenced = /```(?:json)?\s*([\s\S]*?)```/g;
      let match: RegExpExecArray | null;
      while ((match = fenced.exec(text)) !== null) candidate = match[1]!.trim();
      if (!candidate.startsWith('{')) {
        const brace = candidate.lastIndexOf('\n{');
        const start = brace >= 0 ? brace + 1 : candidate.indexOf('{');
        if (start >= 0) candidate = candidate.slice(start);
      }
      let usage: Usage = { ...ZERO_USAGE };
      let answerText = candidate;
      try {
        const parsed = JSON.parse(candidate) as { answer?: unknown; usage?: Partial<Usage> };
        if (parsed && typeof parsed === 'object' && parsed.answer && typeof parsed.answer === 'object') {
          answerText = JSON.stringify(parsed.answer);
          if (parsed.usage) {
            const reported = parsed.usage;
            const inputTokens = Number(reported.inputTokens ?? 0);
            const outputTokens = Number(reported.outputTokens ?? 0);
            const thoughtTokens = Number(reported.thoughtTokens ?? 0);
            usage = { inputTokens, outputTokens, thoughtTokens, cachedTokens: Number(reported.cachedTokens ?? 0), toolTokens: Number(reported.toolTokens ?? 0), totalTokens: Number(reported.totalTokens ?? inputTokens + outputTokens + thoughtTokens) };
          }
        }
      } catch {
        // parseAnswer below reports the problem.
      }
      return { answer: parseAnswer(request, answerText), usage, latencyMs, provider: this.name, model: this.model, raw: text.slice(0, 4000) };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError(String((error as Error).message));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
