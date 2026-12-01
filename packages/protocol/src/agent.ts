import { z } from 'zod';
import { ActionKind, FailureClass } from './events.ts';

/**
 * The agent path: instead of calling a model API, the engine parks a heal request
 * in a directory and waits for an answer. Whatever drives the run (an AI harness
 * through MCP, a CLI, a script) reads the request and writes the answer.
 *
 * Layout of an agent directory:
 *
 *   requests/<id>.json   AgentHealRequest, written by the engine
 *   requests/<id>.jpg    the annotated screenshot, when there is one
 *   answers/<id>.json    AgentHealAnswer, written by the agent
 *   run.json             AgentRunInfo, when the run was started through the tool
 *   output.log           the script's output
 *   exit.json            written when the script has ended
 *
 * These are plain files so that every tool call can be served by a fresh process:
 * a harness may restart its MCP servers at any time.
 */
export const AGENT_DIRS = { requests: 'requests', answers: 'answers' } as const;
export const AGENT_FILES = { run: 'run.json', exit: 'exit.json', output: 'output.log' } as const;

export const AgentHealRequest = z.object({
  id: z.string().regex(/^[\w-]+$/),
  createdAt: z.string(),
  mode: z.enum(['target', 'extract']),
  stepKey: z.string(),
  attempt: z.number().int(),
  intent: z.string(),
  action: ActionKind,
  failure: FailureClass,
  /** The instructions the model gets. The same text the API providers send as the system prompt. */
  system: z.string(),
  /** The step, what went wrong, and the numbered element list. */
  user: z.string(),
  /** JSON Schema the answer must fit. */
  schema: z.record(z.string(), z.unknown()),
  /** Every element number that may be used in the answer. */
  refs: z.array(z.number().int()),
  /** File name of the annotated screenshot inside `requests/`, or null. */
  screenshot: z.string().nullable(),
});
export type AgentHealRequest = z.infer<typeof AgentHealRequest>;

export const AgentHealAnswer = z.object({
  id: z.string().regex(/^[\w-]+$/),
  answeredAt: z.string(),
  /** The answer object. The engine validates it against the request's schema. */
  answer: z.unknown(),
  /** Which model answered, as the agent describes itself. Recorded in the cache and the scoreboard. */
  model: z.string().max(120).optional(),
});
export type AgentHealAnswer = z.infer<typeof AgentHealAnswer>;

export const AgentRunInfo = z.object({
  id: z.string().regex(/^[\w-]+$/),
  script: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  startedAt: z.string(),
  /** Process id of the runner that owns the script. */
  pid: z.number().int().nullable(),
  /** Trace directories that existed before the run, so the run's own trace can be found afterwards. */
  tracesBefore: z.array(z.string()),
  traceRoots: z.array(z.string()),
});
export type AgentRunInfo = z.infer<typeof AgentRunInfo>;

export const AgentRunExit = z.object({ code: z.number().int().nullable(), signal: z.string().nullable(), endedAt: z.string() });
export type AgentRunExit = z.infer<typeof AgentRunExit>;
