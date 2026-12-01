import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ChaosHook } from '@selfheal/debugger';
import { Scoreboard } from '@selfheal/protocol';
import type { HealProvider } from 'selfheal';
import { runSuite } from './runner.ts';

/**
 * Connects the chaos suite to the debugger's Chaos view: the Run suite button
 * starts it, and the scoreboard updates live as scenarios finish.
 */
export function createChaosHook(cwd: string, options: { outDir?: string; provider?: HealProvider; concurrency?: number } = {}): ChaosHook {
  const outDir = resolve(cwd, options.outDir ?? (options.provider ? '.chaos/dev-results' : 'results'));
  let latest: Scoreboard | null = null;
  const file = join(outDir, options.provider ? 'dev-scoreboard-NOT-MEASURED.json' : 'scoreboard.json');
  if (existsSync(file)) {
    const parsed = Scoreboard.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (parsed.success) latest = parsed.data;
  }
  return {
    latest: () => latest,
    run: async (request, onUpdate, isStopped) => {
      const board = await runSuite({
        scenarios: request.scenarios,
        seeds: request.seeds,
        outDir,
        concurrency: options.concurrency ?? 2,
        ...(options.provider ? { provider: options.provider } : {}),
        isStopped,
        onUpdate: (scoreboard) => {
          latest = structuredClone(scoreboard);
          onUpdate(latest);
        },
      });
      latest = board;
      return board;
    },
  };
}
