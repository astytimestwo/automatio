import { z } from 'zod';
import { CacheFile } from './cache.ts';
import { Control } from './controls.ts';
import { EngineEvent, PROTOCOL_VERSION } from './events.ts';

/**
 * Text messages on the debugger WebSocket. Three parties talk over it:
 *
 *   engine (in the script's process) ──events──▶ server ──events──▶ UI
 *   engine ◀──controls── server ◀──controls── UI
 *   UI ◀──server messages──▶ server (run the script, stop it, session info)
 *
 * Screencast frames are separate binary messages (see frame.ts).
 */

export const Role = z.enum(['engine', 'ui']);
export type Role = z.infer<typeof Role>;

/** First message from either side after connecting. */
export const HelloMessage = z.object({
  kind: z.literal('hello'),
  v: z.literal(PROTOCOL_VERSION),
  role: Role,
  pid: z.number().int().optional(),
});

export const EventMessage = z.object({ kind: z.literal('event'), event: EngineEvent });
export const ControlMessage = z.object({ kind: z.literal('control'), control: Control });

/** Scoreboard row. One per scenario and seed; `cold` and `warm` fill in as the runs finish. */
export const ChaosRunResult = z.object({
  status: z.enum(['pass', 'clean-fail', 'fail', 'false-heal', 'error']),
  /** What the portal server recorded, compared with what the scenario expects. */
  groundTruth: z.object({ ok: z.boolean(), detail: z.string() }),
  output: z.object({ ok: z.boolean(), detail: z.string() }),
  durationMs: z.number(),
  heals: z.number().int(),
  healedSteps: z.number().int(),
  llmCalls: z.number().int(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  costUsd: z.number(),
  detectMs: z.array(z.number()),
  recoveryMs: z.array(z.number()),
  failedStep: z.string().nullable(),
  error: z.string().nullable(),
  traceDir: z.string().nullable(),
});
export type ChaosRunResult = z.infer<typeof ChaosRunResult>;

export const ChaosRow = z.object({
  id: z.number().int(),
  name: z.string(),
  description: z.string(),
  seed: z.number().int(),
  /** `dev` seeds were used while building the engine; `held-out` seeds were not. */
  seedGroup: z.enum(['dev', 'held-out']),
  expected: z.enum(['pass', 'clean-fail', 'pass-or-clean-fail']),
  state: z.enum(['queued', 'cold', 'warm', 'done']),
  cold: ChaosRunResult.nullable(),
  warm: ChaosRunResult.nullable(),
});
export type ChaosRow = z.infer<typeof ChaosRow>;

export const ChaosAggregate = z.object({
  seedGroup: z.enum(['dev', 'held-out', 'all']),
  scenarios: z.number().int(),
  /** Scenarios whose cold run met the scenario's expected result. */
  successes: z.number().int(),
  successRate: z.number(),
  /** Runs where the portal recorded an action on the wrong element. */
  falseHeals: z.number().int(),
  falseHealRate: z.number(),
  recoveryP50Ms: z.number().nullable(),
  recoveryP95Ms: z.number().nullable(),
  detectP50Ms: z.number().nullable(),
  detectP95Ms: z.number().nullable(),
  coldLlmCalls: z.number().int(),
  coldCostUsd: z.number(),
  coldCostPerRunUsd: z.number(),
  coldCostPerHealedRunUsd: z.number().nullable(),
  warmLlmCalls: z.number().int(),
  /** Warm-run calls in scenarios whose cold run passed. This is the number that should be zero. */
  warmLlmCallsAfterPass: z.number().int(),
  warmCostUsd: z.number(),
  warmSuccesses: z.number().int(),
});
export type ChaosAggregate = z.infer<typeof ChaosAggregate>;

export const Scoreboard = z.object({
  /** False for runs that used a test adapter instead of a real model. Such runs are never published. */
  measured: z.boolean(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  provider: z.string(),
  model: z.string(),
  prices: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), source: z.string(), asOf: z.string() }).nullable(),
  /** False when the healer reports no token usage (an agent): the cost columns are then unknown, not zero. */
  costReported: z.boolean().default(true),
  machine: z.string(),
  rows: z.array(ChaosRow),
  aggregates: z.array(ChaosAggregate),
});
export type Scoreboard = z.infer<typeof Scoreboard>;

export const TraceSummary = z.object({
  id: z.string(),
  workflow: z.string(),
  startedAt: z.number(),
  status: z.string(),
  steps: z.number().int(),
  heals: z.number().int(),
  costUsd: z.number(),
  durationMs: z.number(),
});
export type TraceSummary = z.infer<typeof TraceSummary>;

/** UI → server. */
export const ServerCommand = z.discriminatedUnion('type', [
  z.object({ type: z.literal('run') }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('chaos.run'), scenarios: z.array(z.number().int()).optional(), seeds: z.array(z.number().int()).optional() }),
  z.object({ type: z.literal('chaos.stop') }),
]);
export type ServerCommand = z.infer<typeof ServerCommand>;

export const SessionInfo = z.object({
  title: z.string(),
  script: z.string().nullable(),
  cwd: z.string(),
  /** A script process is running. */
  running: z.boolean(),
  /** An engine is connected to the server. */
  engineConnected: z.boolean(),
  chaosAvailable: z.boolean(),
  chaosRunning: z.boolean(),
  healing: z.object({ available: z.boolean(), reason: z.string().nullable() }),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

/** Server → UI. */
export const ServerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session'), session: SessionInfo }),
  /** Script process output, one line at a time. */
  z.object({ type: z.literal('stdio'), stream: z.enum(['stdout', 'stderr']), line: z.string() }),
  z.object({ type: z.literal('exit'), code: z.number().int().nullable(), signal: z.string().nullable() }),
  /** A new run is starting: clear the previous run's state. */
  z.object({ type: z.literal('reset') }),
  z.object({ type: z.literal('scoreboard'), scoreboard: Scoreboard }),
  z.object({ type: z.literal('error'), message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

export const CommandMessage = z.object({ kind: z.literal('command'), command: ServerCommand });
export const ServerMessageEnvelope = z.object({ kind: z.literal('server'), message: ServerMessage });

export const WireMessage = z.discriminatedUnion('kind', [HelloMessage, EventMessage, ControlMessage, CommandMessage, ServerMessageEnvelope]);
export type WireMessage = z.infer<typeof WireMessage>;

/** Query-string names used on the WebSocket URL. */
export const WS_PATH = '/ws';
export const TOKEN_PARAM = 'token';
export const ROLE_PARAM = 'role';

/** Id of the element that holds a standalone report's data. */
export const REPORT_DATA_ELEMENT = 'report-data';
export const REPORT_DATA_VERSION = 1;

/**
 * One run's trace with its files inline: what a standalone HTML report embeds. The
 * debugger UI replays it without a server.
 */
export const ReportData = z.object({
  version: z.literal(REPORT_DATA_VERSION),
  /** The trace's id (its directory name). */
  id: z.string(),
  generatedAt: z.string(),
  events: z.array(EngineEvent),
  /** JPEG files of the trace by relative path, base64. */
  images: z.record(z.string(), z.string()),
  /** Text files of the trace by relative path. */
  texts: z.record(z.string(), z.string()),
  /** Screencast frames embedded, out of those the trace holds. */
  frames: z.object({ kept: z.number().int(), total: z.number().int() }),
  /** The workflow's selector cache as it was when the report was made. */
  cache: z.object({ file: z.string(), data: CacheFile }).nullable(),
});
export type ReportData = z.infer<typeof ReportData>;
