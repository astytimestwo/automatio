#!/usr/bin/env node
/**
 * Owns one script started on the agent path. It is launched detached, so the run
 * survives the process that started it (an MCP server may be restarted by its
 * harness at any time). It writes the script's output to `output.log` and its exit
 * status to `exit.json`; everything else about the run is read from those files.
 *
 *   node agent-runner.js <run directory>
 */
import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_FILES, AgentRunInfo } from '@selfheal/protocol';

const dir = process.argv[2];
if (!dir) process.exit(2);
const info = AgentRunInfo.parse(JSON.parse(readFileSync(join(dir, AGENT_FILES.run), 'utf8')));
const log = createWriteStream(join(dir, AGENT_FILES.output), { flags: 'a' });
const child = spawn(process.execPath, [info.script, ...info.args], { cwd: info.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(log, { end: false });
child.stderr.pipe(log, { end: false });
const finish = (code: number | null, signal: string | null) => {
  writeFileSync(join(dir, AGENT_FILES.exit), `${JSON.stringify({ code, signal, endedAt: new Date().toISOString() })}\n`);
  log.end(() => process.exit(0));
};
child.on('error', (error) => {
  log.write(`${error.message}\n`);
  finish(null, null);
});
child.on('close', (code, signal) => finish(code, signal));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => child.kill('SIGTERM'));
