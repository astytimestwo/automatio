#!/usr/bin/env node
/**
 * The word-matching TEST adapter as a command, for use with the command provider:
 *
 *   SELFHEAL_PROVIDER=command SELFHEAL_PROVIDER_INPUT=json \
 *   SELFHEAL_PROVIDER_COMMAND="node packages/chaos/dist/dev/heuristic-cli.js" node examples/export-invoice.ts
 *
 * It lets the examples and the demo run end to end without a model. It is not a
 * healer, and nothing it produces is a measurement.
 */
import type { HealRequest } from 'selfheal';
import { HeuristicProvider } from './heuristic.ts';

let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => (text += chunk));
process.stdin.on('end', () => {
  const payload = JSON.parse(text) as { request: HealRequest };
  const delay = Number(process.env.HEURISTIC_DELAY_MS ?? '0');
  setTimeout(() => {
    void new HeuristicProvider().heal({ ...payload.request, screenshot: null }).then((result) => process.stdout.write(`${JSON.stringify(result.answer)}\n`));
  }, delay);
});
