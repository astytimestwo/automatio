#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatUsd } from '@selfheal/protocol';
import { HeuristicProvider } from './dev/heuristic.ts';
import { startPortal } from './portal/server.ts';
import { runSuite, scoreboardMarkdown } from './runner.ts';
import { SCENARIOS, scenarioById } from './scenarios.ts';

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index >= 0) return args[index + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
}

function numbers(value: string | undefined): number[] | undefined {
  if (!value) return undefined;
  return value
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((part) => Number.isFinite(part));
}

const HELP = `Chaos eval suite

  portal [--port 4100] [--scenario N] [--seed S] [--demo]   serve the mock billing portal
  run    [--scenarios 1,2,…] [--seeds 1,31337,…] [--out DIR] [--concurrency N] [--model ID]
         run the scenarios cold and warm and write the scoreboard (JSON and Markdown)
  list                                                       list the scenarios
  demo                                                       start the portal, the debugger and the example for the demo
  reset  [--port 4100]                                       restore the portal and clear the demo's cache

"run" needs GEMINI_API_KEY. "run --provider heuristic" uses a word-matching test
adapter instead of a model; its scoreboard is marked as not measured.`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'portal': {
      const scenario = scenarioById(Number(flag(args, 'scenario') ?? '0'));
      const portal = await startPortal({ port: Number(flag(args, 'port') ?? '4100'), mutations: scenario?.mutations ?? [], seed: Number(flag(args, 'seed') ?? '1'), demo: args.includes('--demo') });
      console.log(`Portal: ${portal.url}${scenario ? `  (scenario ${scenario.id}: ${scenario.name})` : ''}`);
      console.log('Sign in with ops@example.com / tallyfield-demo. Ctrl+C to stop.');
      process.on('SIGINT', () => void portal.stop().then(() => process.exit(0)));
      await new Promise(() => undefined);
      break;
    }
    case 'list':
      for (const scenario of SCENARIOS) console.log(`${String(scenario.id).padStart(2)}  ${scenario.name.padEnd(30)} ${scenario.description}`);
      break;
    case 'run': {
      const providerName = flag(args, 'provider');
      const heuristic = providerName === 'heuristic';
      if (!heuristic && !process.env.GEMINI_API_KEY) {
        console.error('GEMINI_API_KEY is not set, so the suite cannot be measured.\nSet the key and run again. To exercise the pipeline without a model, use "--provider heuristic"; that run is marked as not measured.');
        process.exitCode = 2;
        return;
      }
      const outDir = resolve(flag(args, 'out') ?? (heuristic ? '.chaos/dev-results' : 'results'));
      let lastLine = '';
      const board = await runSuite({
        scenarios: numbers(flag(args, 'scenarios')),
        seeds: numbers(flag(args, 'seeds')),
        outDir,
        concurrency: Number(flag(args, 'concurrency') ?? '2'),
        model: flag(args, 'model'),
        ...(heuristic ? { provider: new HeuristicProvider() } : {}),
        onUpdate: (scoreboard) => {
          for (const row of scoreboard.rows) {
            if (row.state !== 'done' || !row.cold || !row.warm) continue;
            const key = `${row.id}:${row.seed}`;
            if (printed.has(key)) continue;
            printed.add(key);
            const line = `${String(row.id).padStart(2)} ${row.name.padEnd(30)} seed ${String(row.seed).padEnd(7)} cold ${row.cold.status.padEnd(10)} ${String(row.cold.llmCalls).padStart(2)} calls ${formatUsd(row.cold.costUsd)}  warm ${row.warm.status.padEnd(10)} ${String(row.warm.llmCalls).padStart(2)} calls ${formatUsd(row.warm.costUsd)}${row.cold.error ? `  (${row.cold.error.slice(0, 70)})` : ''}`;
            if (line !== lastLine) console.log(line);
            lastLine = line;
          }
        },
      });
      console.log('');
      for (const item of board.aggregates) {
        console.log(
          `${item.seedGroup.padEnd(8)} success ${item.successes}/${item.scenarios}  false heals ${item.falseHeals}  recovery p50 ${item.recoveryP50Ms ?? '–'} ms p95 ${item.recoveryP95Ms ?? '–'} ms  cold ${item.coldLlmCalls} calls ${formatUsd(item.coldCostUsd)}  warm ${item.warmLlmCallsAfterPass} calls after a pass (${item.warmLlmCalls} in all) ${formatUsd(item.warmCostUsd)}`,
        );
      }
      console.log(`\n${board.measured ? 'Scoreboard' : 'NOT MEASURED (test adapter). Files'} written to ${outDir}`);
      if (board.measured && !args.includes('--no-readme') && !flag(args, 'scenarios')) {
        // The README shows the table from the last complete measured run, never anything else.
        const readme = resolve('README.md');
        if (existsSync(readme)) {
          const text = readFileSync(readme, 'utf8');
          const start = '<!-- scoreboard:start -->';
          const end = '<!-- scoreboard:end -->';
          if (text.includes(start) && text.includes(end)) {
            writeFileSync(readme, `${text.slice(0, text.indexOf(start) + start.length)}\n${scoreboardMarkdown(board)}${text.slice(text.indexOf(end))}`);
            console.log('README.md scoreboard section updated.');
          }
        }
      }
      break;
    }
    case 'demo':
    case 'reset': {
      const { demoCommand } = await import('./demo/command.ts');
      await demoCommand(command, args);
      break;
    }
    default:
      console.log(HELP);
  }
}

const printed = new Set<string>();
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
