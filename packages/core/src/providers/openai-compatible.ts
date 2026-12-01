import { type Usage, ZERO_USAGE } from '@selfheal/protocol';
import { answerJsonSchema, buildUserText, parseAnswer, systemPrompt } from '../healer/prompt.ts';
import { type HealProvider, type HealRequest, type HealResult, ProviderError } from '../healer/provider.ts';

/**
 * A provider for any endpoint that speaks the OpenAI chat-completions format:
 * hosted APIs, gateways and local servers (Ollama, LM Studio, vLLM and the like).
 * It uses plain `fetch`, so it adds no dependency.
 *
 * Prices are not built in. Add the model to the `prices` option (with a source and
 * a date), or healing stays off rather than guessing a cost. A local model can be
 * priced at 0.
 */
export interface OpenAiCompatibleOptions {
  /** Base URL up to and including the version, e.g. `https://api.openai.com/v1` or `http://localhost:11434/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Shown in events and the cache as the provider name. */
  name?: string;
  /**
   * How to ask for JSON. `schema` sends the JSON Schema (structured outputs),
   * `object` asks for a JSON object only, `none` relies on the prompt.
   */
  json?: 'schema' | 'object' | 'none';
  /** Set to false for models without image input. */
  vision?: boolean;
  /** Name of the output-limit parameter the endpoint expects. */
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  headers?: Record<string, string>;
  /** Extra fields merged into the request body, e.g. a reasoning-effort setting. */
  extraBody?: Record<string, unknown>;
}

interface ChatResponse {
  choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> | null; refusal?: string | null }; finish_reason?: string }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
  error?: { message?: string };
}

/** Maps chat-completions usage onto the engine's categories. Reasoning tokens are part of `completion_tokens` there. */
export function usageFromChat(usage: ChatResponse['usage']): Usage {
  if (!usage) return { ...ZERO_USAGE };
  const input = usage.prompt_tokens ?? 0;
  const completion = usage.completion_tokens ?? 0;
  const reasoning = Math.min(usage.completion_tokens_details?.reasoning_tokens ?? 0, completion);
  return { inputTokens: input, outputTokens: completion - reasoning, thoughtTokens: reasoning, cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? 0, toolTokens: 0, totalTokens: usage.total_tokens ?? input + completion };
}

export class OpenAiCompatibleProvider implements HealProvider {
  readonly name: string;
  readonly model: string;
  private readonly options: OpenAiCompatibleOptions;

  constructor(options: OpenAiCompatibleOptions) {
    this.options = options;
    this.name = options.name ?? 'openai-compatible';
    this.model = options.model;
  }

  async heal(request: HealRequest, callOptions: { timeoutMs: number }): Promise<HealResult> {
    const options = this.options;
    const content: Array<Record<string, unknown>> = [{ type: 'text', text: buildUserText(request) }];
    if (request.screenshot && options.vision !== false) {
      const data = Buffer.from(request.screenshot.data.buffer, request.screenshot.data.byteOffset, request.screenshot.data.byteLength).toString('base64');
      content.push({ type: 'image_url', image_url: { url: `data:${request.screenshot.mime};base64,${data}` } });
    }
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [
        { role: 'system', content: systemPrompt(request) },
        { role: 'user', content },
      ],
      [options.maxTokensParam ?? 'max_tokens']: 1024,
      ...options.extraBody,
    };
    const json = options.json ?? 'schema';
    if (json === 'schema') body.response_format = { type: 'json_schema', json_schema: { name: 'heal_answer', strict: true, schema: answerJsonSchema(request) } };
    else if (json === 'object') body.response_format = { type: 'json_object' };

    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${options.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}), ...options.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(callOptions.timeoutMs),
      });
    } catch (error) {
      throw new ProviderError(`${this.name} request failed: ${String((error as Error).message).split('\n')[0]}`, true);
    }
    const latencyMs = Math.round(performance.now() - started);
    let payload: ChatResponse;
    try {
      payload = (await response.json()) as ChatResponse;
    } catch {
      throw new ProviderError(`${this.name} returned status ${response.status} with a body that is not JSON`);
    }
    if (!response.ok) {
      const message = (payload.error?.message ?? `status ${response.status}`).slice(0, 300);
      throw new ProviderError(`${this.name} request failed: ${options.apiKey ? message.split(options.apiKey).join('[api key]') : message}`, response.status === 429 || response.status >= 500);
    }
    const usage = usageFromChat(payload.usage);
    const message = payload.choices?.[0]?.message;
    const raw = typeof message?.content === 'string' ? message.content : Array.isArray(message?.content) ? message.content.map((part) => part.text ?? '').join('') : '';
    try {
      if (raw === '') throw new Error(message?.refusal ? `the model refused: ${message.refusal}` : 'the model returned no text');
      return { answer: parseAnswer(request, raw), usage, latencyMs, provider: this.name, model: this.model, raw };
    } catch (parseError) {
      const error = new ProviderError(String((parseError as Error).message));
      Object.assign(error, { usage, latencyMs });
      throw error;
    }
  }
}
