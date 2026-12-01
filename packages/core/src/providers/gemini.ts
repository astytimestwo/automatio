import { type Usage, ZERO_USAGE } from '@selfheal/protocol';
import { DEFAULT_MODEL, DEFAULT_PRICES, type ModelPrice } from '../cost.ts';
import { answerJsonSchema, buildUserText, parseAnswer, systemPrompt } from '../healer/prompt.ts';
import { type HealProvider, type HealRequest, type HealResult, ProviderError } from '../healer/provider.ts';

/**
 * Gemini adapter, built on Google's official JavaScript SDK (`@google/genai`).
 *
 * It uses the SDK's Interactions API (`ai.interactions.create`), which the SDK and
 * Google's documentation present as the current request style. The shapes used here
 * (input parts, `response_format`, `generation_config.thinking_level`, `usage`
 * fields) were taken from the type definitions of the installed SDK version.
 */
export interface GeminiOptions {
  apiKey: string;
  model?: string;
  /** Thinking and image settings for the model. Defaults to the entry in the built-in price table. */
  settings?: Pick<ModelPrice, 'thinking' | 'imageResolution'>;
}

interface InteractionLike {
  status?: string;
  output_text?: string;
  usage?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_thought_tokens?: number;
    total_cached_tokens?: number;
    total_tool_use_tokens?: number;
    total_tokens?: number;
  };
}

interface GenAiClientLike {
  interactions: { create(params: Record<string, unknown>, options?: Record<string, unknown>): Promise<InteractionLike> };
}

function toBase64(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
}

/** Maps the usage block the API returned onto the engine's categories. Missing fields count as zero. */
export function usageFromInteraction(usage: InteractionLike['usage']): Usage {
  if (!usage) return { ...ZERO_USAGE };
  const inputTokens = usage.total_input_tokens ?? 0;
  const outputTokens = usage.total_output_tokens ?? 0;
  const thoughtTokens = usage.total_thought_tokens ?? 0;
  const cachedTokens = usage.total_cached_tokens ?? 0;
  const toolTokens = usage.total_tool_use_tokens ?? 0;
  return { inputTokens, outputTokens, thoughtTokens, cachedTokens, toolTokens, totalTokens: usage.total_tokens ?? inputTokens + outputTokens + thoughtTokens + toolTokens };
}

function isRetryable(error: unknown): boolean {
  const status = (error as { status?: number; statusCode?: number })?.status ?? (error as { statusCode?: number })?.statusCode;
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  const text = String((error as Error)?.message ?? error);
  return /ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|network/i.test(text);
}

/** Removes anything that looks like the API key from an error message before it is logged. */
function safeMessage(error: unknown, apiKey: string): string {
  let text = String((error as Error)?.message ?? error);
  if (apiKey) text = text.split(apiKey).join('[api key]');
  return text.replace(/key=[A-Za-z0-9_-]{8,}/g, 'key=[api key]').slice(0, 400);
}

export class GeminiProvider implements HealProvider {
  readonly name = 'gemini';
  readonly model: string;
  private readonly apiKey: string;
  private readonly settings: Pick<ModelPrice, 'thinking' | 'imageResolution'>;
  private client: Promise<GenAiClientLike> | null = null;

  constructor(options: GeminiOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_MODEL;
    this.settings = options.settings ?? DEFAULT_PRICES[this.model] ?? { thinking: 'omit' };
  }

  private getClient(): Promise<GenAiClientLike> {
    // Loaded on first use, so scripts that never heal do not pay for importing the SDK.
    // The SDK is an optional peer dependency: it is only needed on this path.
    this.client ??= import('@google/genai').then(
      (sdk) => new sdk.GoogleGenAI({ apiKey: this.apiKey }) as unknown as GenAiClientLike,
      () => {
        this.client = null;
        throw new ProviderError('The Gemini provider needs the package "@google/genai". Install it (npm install @google/genai), or heal through your agent instead, which needs no model SDK.');
      },
    );
    return this.client;
  }

  /**
   * Image cost in tokens. Models with a per-image resolution setting bill a fixed
   * count; older models bill 258 tokens per 768-pixel tile (and 258 for a small image).
   */
  imageTokens(width: number, height: number): number {
    if (this.settings.imageResolution) return { low: 280, medium: 560, high: 1120 }[this.settings.imageResolution];
    if (width <= 384 && height <= 384) return 258;
    const unit = Math.max(256, Math.min(768, Math.floor(Math.min(width, height) / 1.5)));
    return Math.ceil(width / unit) * Math.ceil(height / unit) * 258;
  }

  async heal(request: HealRequest, options: { timeoutMs: number }): Promise<HealResult> {
    const input: Array<Record<string, unknown>> = [{ type: 'text', text: buildUserText(request) }];
    if (request.screenshot) {
      const image: Record<string, unknown> = { type: 'image', data: toBase64(request.screenshot.data), mime_type: request.screenshot.mime };
      if (this.settings.imageResolution) image.resolution = this.settings.imageResolution;
      input.push(image);
    }
    const generationConfig: Record<string, unknown> = { max_output_tokens: 1024 };
    // Latency matters more than depth here: ask for the least reasoning the model offers.
    if (this.settings.thinking !== 'omit') generationConfig.thinking_level = this.settings.thinking;
    const params = {
      model: this.model,
      input,
      system_instruction: systemPrompt(request),
      response_format: { type: 'text', mime_type: 'application/json', schema: answerJsonSchema(request) },
      generation_config: generationConfig,
      // The page snapshot is not kept on the provider's side for later retrieval.
      store: false,
    };

    const client = await this.getClient();
    const started = performance.now();
    let interaction: InteractionLike;
    try {
      interaction = await client.interactions.create(params, { timeout_ms: options.timeoutMs });
    } catch (first) {
      if (!isRetryable(first)) throw new ProviderError(`Gemini request failed: ${safeMessage(first, this.apiKey)}`);
      await new Promise((resolve) => setTimeout(resolve, 400));
      try {
        interaction = await client.interactions.create(params, { timeout_ms: options.timeoutMs });
      } catch (second) {
        throw new ProviderError(`Gemini request failed twice: ${safeMessage(second, this.apiKey)}`, true);
      }
    }
    const latencyMs = Math.round(performance.now() - started);
    const usage = usageFromInteraction(interaction.usage);
    const raw = interaction.output_text ?? '';
    if (interaction.status && interaction.status !== 'completed') {
      const error = new ProviderError(`Gemini returned status "${interaction.status}" instead of a completed answer`);
      (error as ProviderError & { usage?: Usage; latencyMs?: number }).usage = usage;
      (error as ProviderError & { usage?: Usage; latencyMs?: number }).latencyMs = latencyMs;
      throw error;
    }
    let answer;
    try {
      answer = parseAnswer(request, raw);
    } catch (parseError) {
      const error = new ProviderError(String((parseError as Error).message));
      // The call was billed even though the answer is unusable.
      (error as ProviderError & { usage?: Usage; latencyMs?: number }).usage = usage;
      (error as ProviderError & { usage?: Usage; latencyMs?: number }).latencyMs = latencyMs;
      throw error;
    }
    return { answer, usage, latencyMs, provider: this.name, model: this.model, raw };
  }
}

/**
 * One real call with an image and a schema: the check that the key, the model and
 * the request shape work. Used by the environment check, never by a run.
 */
export async function geminiSmokeTest(options: { apiKey: string; model?: string }): Promise<{ ok: boolean; detail: string }> {
  const provider = new GeminiProvider(options);
  // A 1x1 white JPEG.
  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=',
    'base64',
  );
  const request: HealRequest = {
    mode: 'target',
    stepKey: 'smoke-test',
    attempt: 1,
    intent: 'Sign in button',
    action: 'click',
    authored: 'button.login-submit',
    failure: 'not-found',
    failureDetail: '',
    fingerprint: null,
    url: 'http://localhost/login',
    title: 'Sign in',
    tree: 'main\n  heading "Sign in"\n  [1] textbox "Email"\n  [2] textbox "Password"\n  [3] button "Log in"\n  [4] link "Forgot password?"',
    refs: [1, 2, 3, 4],
    screenshot: { mime: 'image/jpeg', data: jpeg, width: 1, height: 1 },
    previous: null,
    fields: [],
  };
  try {
    const result = await provider.heal(request, { timeoutMs: 30000 });
    const answer = result.answer as { outcome: string; target_ref: number | null };
    const ok = answer.outcome === 'target' && answer.target_ref === 3;
    return {
      ok,
      detail: `model ${result.model}, ${result.latencyMs} ms, tokens in/out/thought ${result.usage.inputTokens}/${result.usage.outputTokens}/${result.usage.thoughtTokens}, answer ${JSON.stringify(result.answer)}${ok ? '' : ' (expected target_ref 3)'}`,
    };
  } catch (error) {
    return { ok: false, detail: String((error as Error).message) };
  }
}
