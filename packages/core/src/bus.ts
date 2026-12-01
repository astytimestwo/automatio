import { type EngineEvent, type EventInput, type FrameMeta, PROTOCOL_VERSION } from '@selfheal/protocol';
import type { Redactor } from './redact.ts';

export interface Frame {
  runId: string;
  frame: number;
  ts: number;
  meta: FrameMeta;
  jpeg: Uint8Array;
}

export interface EventConsumer {
  name: string;
  onEvent?(event: EngineEvent): void;
  /** Screencast frames are delivered separately from events: they are large and frequent. */
  onFrame?(frame: Frame): void;
  /** Called once when the run ends. May flush files or close sockets. */
  close?(): Promise<void> | void;
}

/**
 * The engine is an event source. The live debugger, the trace on disk, the CLI
 * reporter and the eval runner are all consumers of this one stream; none of them
 * gets information the others cannot see.
 */
export class EventBus {
  readonly runId: string;
  private readonly consumers: EventConsumer[] = [];
  private readonly redactor: Redactor;
  private seq = 0;

  constructor(runId: string, redactor: Redactor) {
    this.runId = runId;
    this.redactor = redactor;
  }

  add(consumer: EventConsumer): void {
    this.consumers.push(consumer);
  }

  /** Stamps, redacts and delivers an event. A consumer that throws never breaks the run. */
  emit(input: EventInput): EngineEvent {
    const stamped = { v: PROTOCOL_VERSION, seq: this.seq++, ts: Date.now(), runId: this.runId, ...input } as EngineEvent;
    const event = this.redactor.scrubDeep(stamped);
    for (const consumer of this.consumers) {
      if (!consumer.onEvent) continue;
      try {
        consumer.onEvent(event);
      } catch (error) {
        process.stderr.write(`[event consumer ${consumer.name}] ${String(error)}\n`);
      }
    }
    return event;
  }

  frame(frame: Omit<Frame, 'runId'>): void {
    const full: Frame = { runId: this.runId, ...frame };
    for (const consumer of this.consumers) {
      if (!consumer.onFrame) continue;
      try {
        consumer.onFrame(full);
      } catch (error) {
        process.stderr.write(`[event consumer ${consumer.name}] ${String(error)}\n`);
      }
    }
  }

  async close(): Promise<void> {
    for (const consumer of this.consumers) {
      try {
        await consumer.close?.();
      } catch (error) {
        process.stderr.write(`[event consumer ${consumer.name}] ${String(error)}\n`);
      }
    }
  }
}
