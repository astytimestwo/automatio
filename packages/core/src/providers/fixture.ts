import { readFileSync, writeFileSync } from 'node:fs';
import { type Usage, ZERO_USAGE } from '@selfheal/protocol';
import { parseAnswer } from '../healer/prompt.ts';
import { type HealProvider, type HealRequest, type HealResult, ProviderError } from '../healer/provider.ts';

/**
 * Test adapters. They exist so the heal pipeline can be unit-tested without a
 * network or a key. Nothing measured with them may be reported as a result: their
 * provider names start with `test:` and the eval runner refuses to publish a
 * scoreboard from them.
 */
export interface RecordedCall {
  stepKey: string;
  attempt: number;
  answer: unknown;
  usage: Usage;
  latencyMs: number;
  model: string;
}

/** Replays recorded answers, matched by step key and attempt number. */
export class FixtureProvider implements HealProvider {
  readonly name = 'test:fixture';
  readonly model = 'fixture';
  private readonly calls: RecordedCall[];
  /** Requests received, for assertions. */
  readonly requests: HealRequest[] = [];

  constructor(calls: RecordedCall[]) {
    this.calls = calls;
  }

  static fromFile(file: string): FixtureProvider {
    return new FixtureProvider(JSON.parse(readFileSync(file, 'utf8')) as RecordedCall[]);
  }

  async heal(request: HealRequest): Promise<HealResult> {
    this.requests.push(request);
    const call = this.calls.find((item) => item.stepKey === request.stepKey && item.attempt === request.attempt);
    if (!call) throw new ProviderError(`no recorded answer for step "${request.stepKey}" attempt ${request.attempt}`);
    const answer = parseAnswer(request, JSON.stringify(call.answer));
    return { answer, usage: call.usage, latencyMs: call.latencyMs, provider: this.name, model: call.model, raw: JSON.stringify(call.answer) };
  }
}

/** Wraps a real provider and saves every answer, to build a fixture file. */
export class RecordingProvider implements HealProvider {
  readonly name: string;
  readonly model: string;
  private readonly inner: HealProvider;
  private readonly file: string;
  private readonly calls: RecordedCall[] = [];

  constructor(inner: HealProvider, file: string) {
    this.inner = inner;
    this.file = file;
    this.name = inner.name;
    this.model = inner.model;
  }

  imageTokens(width: number, height: number): number {
    return this.inner.imageTokens?.(width, height) ?? 0;
  }

  async heal(request: HealRequest, options: { timeoutMs: number }): Promise<HealResult> {
    const result = await this.inner.heal(request, options);
    this.calls.push({ stepKey: request.stepKey, attempt: request.attempt, answer: result.answer, usage: result.usage, latencyMs: result.latencyMs, model: result.model });
    writeFileSync(this.file, `${JSON.stringify(this.calls, null, 2)}\n`);
    return result;
  }
}

/** A provider driven by a function, for tests that compute the answer from the request. */
export class ScriptedProvider implements HealProvider {
  readonly name: string;
  readonly model: string;
  readonly requests: HealRequest[] = [];
  private readonly respond: (request: HealRequest) => unknown | Promise<unknown>;
  private readonly usage: Usage;

  constructor(respond: (request: HealRequest) => unknown | Promise<unknown>, options: { name?: string; model?: string; usage?: Usage } = {}) {
    this.respond = respond;
    this.name = options.name ?? 'test:scripted';
    this.model = options.model ?? 'scripted';
    this.usage = options.usage ?? { ...ZERO_USAGE };
  }

  async heal(request: HealRequest): Promise<HealResult> {
    this.requests.push(request);
    const started = performance.now();
    const raw = JSON.stringify(await this.respond(request));
    const answer = parseAnswer(request, raw);
    return { answer, usage: this.usage, latencyMs: Math.round(performance.now() - started), provider: this.name, model: this.model, raw };
  }
}

export function isTestProvider(name: string): boolean {
  return name.startsWith('test:');
}
