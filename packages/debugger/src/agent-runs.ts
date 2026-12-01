import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_DIRS, AGENT_FILES, AgentHealRequest, AgentRunExit, AgentRunInfo, BRAND, envName } from '@selfheal/protocol';
import { type RunDigest, digestRun, listTraceDirs } from './traces.ts';

/**
 * Runs on the agent path, as files. Every function here works from the directory
 * alone, so the MCP tools and the CLI commands can each be served by a fresh
 * process.
 */
export function agentRoot(cwd: string): string {
  return join(resolve(cwd), BRAND.dir, 'agent');
}

/** A run id under the agent root, or a directory inside the working directory. */
export function resolveRunDir(cwd: string, run: string): string | null {
  const base = resolve(cwd);
  const dir = /^[\w-]+$/.test(run) ? join(agentRoot(cwd), run) : resolve(base, run);
  if (dir !== base && !dir.startsWith(base + sep)) return null;
  return existsSync(dir) && statSync(dir).isDirectory() ? dir : null;
}

export function startAgentRun(options: { cwd: string; script: string; args?: string[]; env?: Record<string, string>; traceRoots: string[]; heal?: 'agent' | 'configured' | 'off'; timeoutMs?: number }): { info: AgentRunInfo; dir: string } {
  const cwd = resolve(options.cwd);
  const root = agentRoot(cwd);
  mkdirSync(root, { recursive: true });
  const ignore = join(root, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '# Scratch data of runs driven by an agent.\n*\n');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const id = `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
  const dir = join(root, id);
  mkdirSync(join(dir, AGENT_DIRS.requests), { recursive: true });
  mkdirSync(join(dir, AGENT_DIRS.answers), { recursive: true });
  const info: AgentRunInfo = { id, script: resolve(cwd, options.script), args: options.args ?? [], cwd, startedAt: new Date().toISOString(), pid: null, tracesBefore: listTraceDirs(options.traceRoots), traceRoots: options.traceRoots };
  writeFileSync(join(dir, AGENT_FILES.run), `${JSON.stringify(info, null, 2)}\n`);
  const heal = options.heal ?? 'agent';
  const env: Record<string, string | undefined> = { ...process.env, ...options.env, NODE_NO_WARNINGS: '1' };
  if (heal === 'agent') {
    env[envName('PROVIDER')] = 'agent';
    env[envName('AGENT_DIR')] = dir;
    if (options.timeoutMs) env[envName('AGENT_TIMEOUT_MS')] = String(options.timeoutMs);
  } else if (heal === 'off') env[envName('HEAL')] = 'off';
  const runner = join(dirname(fileURLToPath(import.meta.url)), 'agent-runner.js');
  const child = spawn(process.execPath, [runner, dir], { cwd, env, detached: true, stdio: 'ignore' });
  child.unref();
  info.pid = child.pid ?? null;
  writeFileSync(join(dir, AGENT_FILES.run), `${JSON.stringify(info, null, 2)}\n`);
  return { info, dir };
}

export function outputTail(dir: string, lines = 30): string {
  try {
    return readFileSync(join(dir, AGENT_FILES.output), 'utf8').split('\n').slice(-lines).join('\n').slice(-6000);
  } catch {
    return '';
  }
}

function readJson<T>(file: string, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The oldest heal request that has no answer yet. */
export function pendingRequest(dir: string): { request: AgentHealRequest; screenshot: string | null } | null {
  let names: string[] = [];
  try {
    names = readdirSync(join(dir, AGENT_DIRS.requests)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const request = readJson(join(dir, AGENT_DIRS.requests, name), AgentHealRequest);
    if (!request || existsSync(join(dir, AGENT_DIRS.answers, `${request.id}.json`))) continue;
    const shot = request.screenshot ? join(dir, AGENT_DIRS.requests, request.screenshot) : null;
    return { request, screenshot: shot && existsSync(shot) ? shot : null };
  }
  return null;
}

function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export type WaitResult =
  | { type: 'heal_request'; request: AgentHealRequest; screenshot: string | null }
  | { type: 'finished'; exit: AgentRunExit | null; runs: RunDigest[]; output: string }
  | { type: 'still_running'; output: string };

/** Blocks until the run needs an answer or has ended, or until the time is up. */
export async function waitForRun(dir: string, timeoutMs: number): Promise<WaitResult> {
  const info = readJson(join(dir, AGENT_FILES.run), AgentRunInfo);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pending = pendingRequest(dir);
    if (pending) return { type: 'heal_request', ...pending };
    const exit = readJson(join(dir, AGENT_FILES.exit), AgentRunExit);
    const gone = info !== null && !alive(info.pid) && Date.now() - Date.parse(info.startedAt) > 3000;
    if (exit || gone) {
      const runs = info ? listTraceDirs(info.traceRoots).filter((trace) => !info.tracesBefore.includes(trace)).map((trace) => digestRun(trace)) : [];
      return { type: 'finished', exit, runs, output: outputTail(dir) };
    }
    if (Date.now() >= deadline) return { type: 'still_running', output: outputTail(dir, 12) };
    await new Promise((done) => setTimeout(done, 150));
  }
}

/** Records the agent's answer to one heal request. The engine validates it. */
export function answerHeal(dir: string, heal: string, answer: unknown, model?: string): { ok: boolean; message: string } {
  if (!/^[\w-]+$/.test(heal)) return { ok: false, message: 'Not a heal id.' };
  if (!existsSync(join(dir, AGENT_DIRS.requests, `${heal}.json`))) return { ok: false, message: `No open heal request "${heal}". It may have timed out or been answered already.` };
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return { ok: false, message: 'The answer must be a JSON object that fits the schema given with the request.' };
  const file = join(dir, AGENT_DIRS.answers, `${heal}.json`);
  if (existsSync(file)) return { ok: false, message: 'This heal request has already been answered.' };
  mkdirSync(join(dir, AGENT_DIRS.answers), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ id: heal, answeredAt: new Date().toISOString(), answer, ...(model ? { model: model.slice(0, 120) } : {}) })}\n`);
  renameSync(temp, file);
  return { ok: true, message: 'Answer recorded. The engine now validates it by performing the step.' };
}

export function stopRun(dir: string): boolean {
  const info = readJson(join(dir, AGENT_FILES.run), AgentRunInfo);
  if (!info || !alive(info.pid)) return false;
  try {
    process.kill(info.pid!, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

/** How a heal request is put to an agent: the same rules and data an API provider would send. */
export function describeRequest(run: string, request: AgentHealRequest): string {
  const head = {
    type: 'heal_request',
    run,
    heal: request.id,
    step: request.intent,
    action: request.action,
    failure: request.failure,
    attempt: request.attempt,
    what_to_do: `Read the rules and the page below, choose, then call answer_heal with run "${run}", heal "${request.id}" and an "answer" object that fits the schema. Then call wait_for_run again.`,
    answer_schema: request.schema,
  };
  return `${JSON.stringify(head, null, 2)}\n\n=== RULES ===\n${request.system}\n\n=== STEP AND PAGE ===\n${request.user}`;
}
