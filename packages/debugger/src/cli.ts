#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { BRAND, envName } from '@selfheal/protocol';
import { type ChaosHook, startDebugger } from './server.ts';

const HELP = `${BRAND.name} — live debugger

  ${BRAND.name} debug <script> [--port N] [--exec "<command>"] [--open] [-- script args]
      Serve the debugger UI. Its Run button starts the script, which connects back.
      --exec   command that runs the script (default: this Node binary; e.g. --exec "npx tsx")
      --chaos  also load the chaos suite view (needs the chaos package installed)

  ${BRAND.name} trace <trace directory> [--port N] [--open]
      Open a saved run and scrub through it.

  ${BRAND.name} report [trace directory] [-o <file>] [--max-frames N] [--open]
      Write one self-contained HTML file for a saved run: the steps, each heal with its
      screenshot and checks, the output, and a scrubbable replay. It opens from disk with
      no server and loads nothing from the network. Without a directory: the latest run
      under ./${BRAND.dir}/traces. Default output: report.html inside the trace directory.

  ${BRAND.name} promote <script or directory...> [--cache <file or directory>] [--include-fragile] [--write]
      Move cached heals into the script source. Prints a diff that replaces each broken
      selector with its healed locator; nothing is changed without --write. With --write
      the files are edited and the promoted heals are cleared from the cache.
      --cache  cache file or directory to read (default: ./${BRAND.dir})

  ${BRAND.name} mcp
      Serve the Model Context Protocol on standard input and output, so an AI coding
      agent can run scripts, heal their failing steps itself (no model API key needed),
      read traces and review the selector cache.
      Register it in your agent, for example:  claude mcp add ${BRAND.name} -- npx ${BRAND.name} mcp

  ${BRAND.name} agent start <script> [-- script args]     start a run whose heal requests wait for an answer
  ${BRAND.name} agent wait <run> [--timeout seconds]      next heal request, or the final result (JSON)
  ${BRAND.name} agent answer <run> <heal> '<json answer>' [--model name]
  ${BRAND.name} agent stop <run>
      The same loop as the MCP tools, as commands, for harnesses that run shell commands.
      <run> is a run id, or a directory used with ${envName('AGENT_DIR')}.

The UI is served on 127.0.0.1 only and needs the token in the printed URL.`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function openInBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    // The URL is printed; opening it is a convenience.
  }
}

async function loadChaos(): Promise<ChaosHook | undefined> {
  try {
    const name = `@${BRAND.name}/chaos`;
    const chaos = (await import(name)) as { createChaosHook?: (cwd: string) => ChaosHook };
    return chaos.createChaosHook?.(process.cwd());
  } catch {
    console.error('The chaos package is not installed; the Chaos view will be empty.');
    return undefined;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const split = argv.indexOf('--');
  const args = split >= 0 ? argv.slice(0, split) : argv;
  const scriptArgs = split >= 0 ? argv.slice(split + 1) : [];
  const [command, target] = args;
  const port = Number(option(args, 'port') ?? '4600');

  if (command === 'debug') {
    if (!target || target.startsWith('--')) throw new Error('Give the script to debug, e.g. "debug ./script.ts".');
    const script = resolve(target);
    if (!existsSync(script)) throw new Error(`No such script: ${script}`);
    const exec = option(args, 'exec')?.split(/\s+/).filter(Boolean);
    const handle = await startDebugger({ script, port, exec, scriptArgs, chaos: args.includes('--chaos') ? await loadChaos() : undefined });
    console.log(`${BRAND.title} debugger: ${handle.url}`);
    console.log(`Script: ${script}\nPress Run in the UI, or Ctrl+C here to stop.`);
    if (args.includes('--open')) openInBrowser(handle.url);
    process.on('SIGINT', () => void handle.close().then(() => process.exit(0)));
    return;
  }
  if (command === 'trace') {
    if (!target) throw new Error('Give the trace directory to open.');
    const dir = resolve(target);
    if (!existsSync(dir) || !statSync(dir).isDirectory() || !existsSync(resolve(dir, 'events.jsonl'))) throw new Error(`${dir} is not a trace directory (it has no events.jsonl).`);
    const handle = await startDebugger({ script: null, port, traceRoots: [dirname(dir)], cacheDirs: [] });
    const url = `${handle.url}&trace=${encodeURIComponent(basename(dir))}`;
    console.log(`${BRAND.title} trace viewer: ${url}\nCtrl+C to stop.`);
    if (args.includes('--open')) openInBrowser(url);
    process.on('SIGINT', () => void handle.close().then(() => process.exit(0)));
    return;
  }
  if (command === 'agent') {
    const { answerHeal, describeRequest, resolveRunDir, startAgentRun, stopRun, waitForRun } = await import('./agent-runs.ts');
    const cwd = process.cwd();
    const action = target;
    const positional = args.slice(2).filter((arg, index, all) => !arg.startsWith('--') && !(index > 0 && ['--timeout', '--model'].includes(all[index - 1]!)));
    const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
    if (action === 'start') {
      if (!positional[0] || !existsSync(resolve(positional[0]))) throw new Error('Give the script to run.');
      const { info } = startAgentRun({ cwd, script: positional[0], args: scriptArgs, traceRoots: [resolve(cwd, BRAND.dir, 'traces')] });
      print({ run: info.id, next: `${BRAND.name} agent wait ${info.id}` });
      return;
    }
    const dir = positional[0] ? resolveRunDir(cwd, positional[0]) : null;
    if (!dir) throw new Error('No such run.');
    if (action === 'wait') {
      const result = await waitForRun(dir, Math.max(1, Number(option(args, 'timeout') ?? '45')) * 1000);
      if (result.type === 'heal_request') {
        console.log(describeRequest(positional[0]!, result.request).replace('call answer_heal with run', `run "${BRAND.name} agent answer" with run`));
        console.log(`\n=== SCREENSHOT ===\n${result.screenshot ?? '(none)'}`);
      } else if (result.type === 'finished') print({ type: 'finished', exitCode: result.exit?.code ?? null, runs: result.runs, outputTail: result.output });
      else print({ type: 'still_running', outputTail: result.output });
      return;
    }
    if (action === 'answer') {
      let answer: unknown;
      try {
        answer = JSON.parse(positional[2] ?? '');
      } catch {
        throw new Error('The answer must be JSON.');
      }
      const result = answerHeal(dir, positional[1] ?? '', answer, option(args, 'model'));
      if (!result.ok) throw new Error(result.message);
      console.log(result.message);
      return;
    }
    if (action === 'stop') {
      console.log(stopRun(dir) ? 'Stop signal sent.' : 'The run is not running.');
      return;
    }
    throw new Error('Use: agent start | wait | answer | stop');
  }
  if (command === 'report') {
    const { writeReport } = await import('./report.ts');
    const { listTraceDirs } = await import('./traces.ts');
    const given = target && !target.startsWith('-') ? resolve(target) : undefined;
    const dir = given ?? listTraceDirs([resolve(process.cwd(), BRAND.dir, 'traces')])[0];
    if (!dir) throw new Error(`No saved run under ./${BRAND.dir}/traces. Give a trace directory.`);
    const outIndex = args.indexOf('-o');
    const out = outIndex >= 0 ? args[outIndex + 1] : option(args, 'out');
    const maxFrames = option(args, 'max-frames');
    const result = writeReport({ traceDir: dir, out: out ? resolve(out) : undefined, maxFrames: maxFrames ? Number(maxFrames) : undefined });
    const frames = result.frames.kept < result.frames.total ? `${result.frames.kept} of ${result.frames.total} frames` : `${result.frames.kept} frames`;
    console.log(`${result.file}\n${result.status} · ${result.heals} ${result.heals === 1 ? 'heal' : 'heals'} · ${frames} · ${(result.bytes / 1024 / 1024).toFixed(1)} MB`);
    if (args.includes('--open')) openInBrowser(result.file);
    return;
  }
  if (command === 'promote') {
    const { describePromotion, promote } = await import('./promote.ts');
    const cache = option(args, 'cache');
    const sources = args.slice(1).filter((arg, index, all) => !arg.startsWith('--') && all[index - 1] !== '--cache');
    if (sources.length === 0) throw new Error('Give the script files or directories to look in, e.g. "promote src".');
    const cwd = process.cwd();
    const result = promote({ cwd, sources, caches: [cache ?? resolve(cwd, BRAND.dir)], includeFragile: args.includes('--include-fragile'), write: args.includes('--write') });
    console.log(describePromotion(result, { cwd, color: process.stdout.isTTY === true && !process.env.NO_COLOR }));
    return;
  }
  if (command === 'mcp') {
    const { serveMcp } = await import('./mcp.ts');
    await serveMcp({ cwd: process.cwd() });
    return;
  }
  console.log(HELP);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
