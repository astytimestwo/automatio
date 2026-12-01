import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_DIRS, AgentHealAnswer, type AgentHealRequest, ZERO_USAGE, slugify } from '@selfheal/protocol';
import { writeAtomic } from '../cache.ts';
import { answerJsonSchema, buildUserText, parseAnswer, systemPrompt } from '../healer/prompt.ts';
import { type HealProvider, type HealRequest, type HealResult, ProviderError } from '../healer/provider.ts';

/**
 * The agent path: the heal request is parked in a directory and answered by
 * whatever is driving the run, typically an AI coding agent through the MCP tools
 * (`wait_for_run`, `answer_heal`). No model API and no key are involved; the
 * agent's own model does the pointing.
 *
 * The request carries exactly what an API provider would send: the same
 * instructions, the same element list, the same screenshot, the same answer schema.
 * The answer goes through the same validation.
 *
 * An agent does not report token usage, so cost is shown as "not reported" and the
 * spend cap cannot apply. The per-run heal limit still does.
 */
export interface AgentProviderOptions {
  /** The agent directory. See `packages/protocol/src/agent.ts` for its layout. */
  dir: string;
  /** How long to wait for an answer. An agent turn is slow compared with an API call. Default 5 minutes. */
  timeoutMs?: number;
  /** Label used until an answer names the model that gave it. */
  model?: string;
}

export class AgentProvider implements HealProvider {
  readonly name = 'agent';
  model: string;
  readonly costReporting = 'none' as const;
  private readonly dir: string;
  private readonly timeoutMs: number;
  private counter = 0;

  constructor(options: AgentProviderOptions) {
    this.dir = options.dir;
    this.timeoutMs = options.timeoutMs ?? 300_000;
    this.model = options.model ?? 'agent';
    mkdirSync(join(this.dir, AGENT_DIRS.requests), { recursive: true });
    mkdirSync(join(this.dir, AGENT_DIRS.answers), { recursive: true });
  }

  async heal(request: HealRequest, callOptions: { timeoutMs: number }): Promise<HealResult> {
    const id = `${Date.now().toString(36)}${(this.counter++).toString(36)}-${slugify(request.stepKey).slice(0, 40)}-${request.attempt}`;
    const requests = join(this.dir, AGENT_DIRS.requests);
    const answerFile = join(this.dir, AGENT_DIRS.answers, `${id}.json`);
    const parked: AgentHealRequest = {
      id,
      createdAt: new Date().toISOString(),
      mode: request.mode,
      stepKey: request.stepKey,
      attempt: request.attempt,
      intent: request.intent,
      action: request.action,
      failure: request.failure,
      system: systemPrompt(request),
      user: buildUserText(request),
      schema: answerJsonSchema(request),
      refs: request.refs,
      screenshot: request.screenshot ? `${id}.jpg` : null,
    };
    // The screenshot goes first, the request last and atomically: a reader that sees
    // the request can rely on everything it names being there.
    if (request.screenshot) writeFileSync(join(requests, `${id}.jpg`), request.screenshot.data);
    writeAtomic(join(requests, `${id}.json`), `${JSON.stringify(parked, null, 2)}\n`);

    const started = performance.now();
    const deadline = Date.now() + Math.max(callOptions.timeoutMs, this.timeoutMs);
    try {
      for (;;) {
        if (existsSync(answerFile)) {
          let parsed: ReturnType<typeof AgentHealAnswer.safeParse>;
          try {
            parsed = AgentHealAnswer.safeParse(JSON.parse(readFileSync(answerFile, 'utf8')));
          } catch {
            // The agent is still writing the file.
            await new Promise((resolve) => setTimeout(resolve, 60));
            continue;
          }
          if (!parsed.success) throw new ProviderError('the agent wrote an answer file that is not an answer');
          if (parsed.data.model) this.model = parsed.data.model;
          const raw = JSON.stringify(parsed.data.answer);
          let answer: HealResult['answer'];
          try {
            answer = parseAnswer(request, raw);
          } catch (error) {
            throw new ProviderError(String((error as Error).message).replace('the model', 'the agent'));
          }
          return { answer, usage: { ...ZERO_USAGE }, latencyMs: Math.round(performance.now() - started), provider: this.name, model: this.model, raw };
        }
        if (Date.now() > deadline) throw new ProviderError(`no agent answered the heal request within ${Math.round(Math.max(callOptions.timeoutMs, this.timeoutMs) / 1000)} s`, true);
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    } finally {
      // An answered or abandoned request must not be offered again.
      rmSync(join(requests, `${id}.json`), { force: true });
    }
  }
}
