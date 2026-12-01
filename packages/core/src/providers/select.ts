import { envName, readEnv } from '@selfheal/protocol';
import type { ResolvedOptions } from '../config.ts';
import type { HealProvider } from '../healer/provider.ts';
import { AgentProvider } from './agent.ts';
import { CommandProvider } from './command.ts';
import { GeminiProvider } from './gemini.ts';
import { OpenAiCompatibleProvider } from './openai-compatible.ts';

/**
 * Picks the built-in provider from the options and the environment, so a script
 * can be pointed at a different model without changing its code:
 *
 *   <PREFIX>_PROVIDER=agent               <PREFIX>_AGENT_DIR (set by the MCP tool start_run): the driving agent answers
 *   <PREFIX>_PROVIDER=gemini   (default)  GEMINI_API_KEY, <PREFIX>_MODEL
 *   <PREFIX>_PROVIDER=openai              <PREFIX>_BASE_URL or OPENAI_BASE_URL, <PREFIX>_API_KEY or OPENAI_API_KEY, <PREFIX>_MODEL
 *   <PREFIX>_PROVIDER=command             <PREFIX>_PROVIDER_COMMAND="my-agent --print", <PREFIX>_PROVIDER_INPUT=prompt|json
 *
 * Returns the provider, or the reason why there is none.
 */
export function providerFromEnvironment(options: ResolvedOptions): { provider: HealProvider | null; reason: string | null } {
  const kind = (readEnv('PROVIDER') ?? 'gemini').toLowerCase();
  if (kind === 'gemini') {
    const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) return { provider: null, reason: 'GEMINI_API_KEY is not set' };
    return { provider: new GeminiProvider({ apiKey, model: options.model }), reason: null };
  }
  if (kind === 'openai' || kind === 'openai-compatible') {
    const model = options.model;
    if (!model) return { provider: null, reason: `${envName('MODEL')} is not set (the model id to send to the endpoint)` };
    const baseUrl = readEnv('BASE_URL') ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1';
    const apiKey = options.apiKey ?? readEnv('API_KEY') ?? process.env.OPENAI_API_KEY;
    return { provider: new OpenAiCompatibleProvider({ baseUrl, apiKey, model, vision: options.vision !== 'never' }), reason: null };
  }
  if (kind === 'command') {
    const command = (readEnv('PROVIDER_COMMAND') ?? '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((part) => part.replace(/^(["'])(.*)\1$/, '$2')) ?? [];
    if (command.length === 0) return { provider: null, reason: `${envName('PROVIDER_COMMAND')} is not set` };
    const input = readEnv('PROVIDER_INPUT') === 'json' ? 'json' : 'prompt';
    return { provider: new CommandProvider({ command, model: options.model, input }), reason: null };
  }
  if (kind === 'agent') {
    const dir = readEnv('AGENT_DIR');
    if (!dir) return { provider: null, reason: `${envName('AGENT_DIR')} is not set (start the run through the MCP tool start_run, or "agent start")` };
    const timeout = Number(readEnv('AGENT_TIMEOUT_MS') ?? '');
    return { provider: new AgentProvider({ dir, ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}), ...(options.model ? { model: options.model } : {}) }), reason: null };
  }
  return { provider: null, reason: `unknown provider "${kind}" in ${envName('PROVIDER')} (use agent, gemini, openai or command)` };
}
