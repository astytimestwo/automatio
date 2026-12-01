#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { BRAND } from '@selfheal/protocol';
import { type ChaosHook, startDebugger } from './server.ts';

const HELP = `${BRAND.name} — live debugger

  ${BRAND.name} debug <script> [--port N] [--exec "<command>"] [--open] [-- script args]
      Serve the debugger UI. Its Run button starts the script, which connects back.
      --exec   command that runs the script (default: this Node binary; e.g. --exec "npx tsx")
      --chaos  also load the chaos suite view (needs the chaos package installed)

  ${BRAND.name} trace <trace directory> [--port N] [--open]
      Open a saved run and scrub through it.

  ${BRAND.name} mcp
      Serve the Model Context Protocol on standard input and output, so an AI coding
      agent can run scripts, read traces and heals, and review the selector cache.
      Register it in your agent, for example:  claude mcp add ${BRAND.name} -- npx ${BRAND.name} mcp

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
