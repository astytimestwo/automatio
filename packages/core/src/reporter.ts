import { type EngineEvent, describeLocator, formatDuration, formatUsd } from '@selfheal/protocol';
import type { EventConsumer } from './bus.ts';

const ICON: Record<string, string> = { passed: '✓', healed: '✚', failed: '✗', skipped: '–', human: '☺' };

/**
 * Prints one line per step. It is a consumer of the same event stream as the
 * debugger and the trace; it has no access to anything they cannot see.
 */
export function lineReporter(write: (line: string) => void = (line) => void process.stderr.write(`${line}\n`)): EventConsumer {
  const intents = new Map<number, { intent: string; action: string }>();
  // False when the healer reports no token usage: a cost of $0 would then be a guess, not a measurement.
  let costReported = true;
  return {
    name: 'line-reporter',
    onEvent(event: EngineEvent) {
      switch (event.type) {
        case 'run.started': {
          costReported = event.healing.costReported !== false;
          const healing = event.healing.enabled ? `healing on (${event.healing.model})` : `healing off: ${event.healing.reason ?? 'disabled'}`;
          write(`▶ ${event.workflow} · ${healing}`);
          break;
        }
        case 'step.started':
          intents.set(event.index, { intent: event.intent, action: event.action });
          break;
        case 'step.failure':
          write(`  ! ${intents.get(event.index)?.intent ?? ''}: ${event.failure} after ${formatDuration(event.detectMs)} (${event.message})${event.willHeal ? ' → self-healing' : event.noHealReason ? ` · no heal: ${event.noHealReason}` : ''}`);
          break;
        case 'heal.finished': {
          const what = event.locator ? ` → ${describeLocator(event.locator)}` : '';
          write(`    heal #${event.attempt}: ${event.outcome}${what} · ${formatDuration(event.modelMs)} model · ${costReported ? formatUsd(event.costUsd) : 'cost not reported'} · ${event.reason}`);
          break;
        }
        case 'gate':
          write(`  ⏸ gate (${event.reason}): next: ${event.next}${event.attended ? ' · waiting for a human' : ' · no debugger attached'}`);
          break;
        case 'step.finished': {
          const step = intents.get(event.index);
          const cost = event.costUsd > 0 ? ` · ${formatUsd(event.costUsd)}` : '';
          const how = event.status === 'healed' ? ` · healed in ${formatDuration(event.recoveryMs ?? 0)}` : event.resolvedBy === 'cache' ? ' · cached heal' : '';
          const handler = event.handlerFired ? ' · blocker handler' : '';
          const error = event.error ? ` · ${event.error.message}` : '';
          write(`${ICON[event.status] ?? '?'} ${String(event.index + 1).padStart(2)} ${(step?.action ?? '').padEnd(7)} ${step?.intent ?? ''} · ${formatDuration(event.durationMs)}${how}${handler}${cost}${error}`);
          break;
        }
        case 'output':
          if (!event.ok) for (const issue of event.issues.slice(0, 8)) write(`    invalid data at ${issue.path || '(root)'}: ${issue.message}`);
          break;
        case 'log':
          if (event.level !== 'info') write(`  ${event.level}: ${event.message}`);
          break;
        case 'run.finished':
          write(`■ ${event.summary}`);
          break;
        default:
          break;
      }
    },
  };
}
