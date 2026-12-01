import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type EngineEvent, PROTOCOL_VERSION, type Rect } from '@selfheal/protocol';
import type { EventConsumer, Frame } from './bus.ts';
import { writeAtomic } from './cache.ts';

/**
 * Writes one directory per run:
 *
 *   events.jsonl          every engine event, one JSON object per line
 *   frames/000042.jpg     sampled screencast frames (referenced by `frame` events)
 *   heals/<id>/…          for each heal: the exact context sent, the screenshot, the response
 *   output.json           validated extraction output
 *
 * The debugger opens such a directory and scrubs through it the same way it shows a
 * live run. Everything arrives here already redacted: events pass through the bus,
 * and heal artifacts are scrubbed by the healer before they are handed over.
 */
export class TraceWriter implements EventConsumer {
  readonly name = 'trace';
  readonly dir: string;
  private readonly eventsFile: string;
  private readonly frameIntervalMs: number;
  private readonly maxFrames: number;
  private lastFrameAt = 0;
  private framesWritten = 0;
  private lastSeq = 0;
  private pendingFrame: Frame | null = null;

  constructor(root: string, runId: string, options: { frameIntervalMs: number; maxFrames: number; keep: number }) {
    this.frameIntervalMs = options.frameIntervalMs;
    this.maxFrames = options.maxFrames;
    mkdirSync(root, { recursive: true });
    ensureIgnored(root);
    pruneTraces(root, options.keep - 1);
    this.dir = join(root, runId);
    mkdirSync(join(this.dir, 'frames'), { recursive: true });
    this.eventsFile = join(this.dir, 'events.jsonl');
    writeFileSync(this.eventsFile, '');
  }

  onEvent(event: EngineEvent): void {
    this.lastSeq = event.seq;
    // A step boundary is a good moment to keep the newest frame, whatever the sampling interval says.
    if (this.pendingFrame && (event.type === 'step.finished' || event.type === 'heal.finished' || event.type === 'gate' || event.type === 'run.finished')) {
      this.writeFrame(this.pendingFrame);
    }
    appendFileSync(this.eventsFile, `${JSON.stringify(event)}\n`);
    if (event.type === 'output' && event.ok) {
      writeAtomic(join(this.dir, 'output.json'), `${JSON.stringify(event.data, null, 2)}\n`);
    }
  }

  onFrame(frame: Frame): void {
    if (this.framesWritten >= this.maxFrames) return;
    if (frame.ts - this.lastFrameAt < this.frameIntervalMs) {
      this.pendingFrame = frame;
      return;
    }
    this.writeFrame(frame);
  }

  private writeFrame(frame: Frame): void {
    if (this.framesWritten >= this.maxFrames) return;
    this.pendingFrame = null;
    this.lastFrameAt = frame.ts;
    this.framesWritten += 1;
    const file = `frames/${String(frame.frame).padStart(6, '0')}.jpg`;
    writeFileSync(join(this.dir, file), frame.jpeg);
    const event = { v: PROTOCOL_VERSION, seq: this.lastSeq, ts: frame.ts, runId: frame.runId, type: 'frame', frame: frame.frame, file, meta: frame.meta };
    appendFileSync(this.eventsFile, `${JSON.stringify(event)}\n`);
  }

  /** Stores a heal artifact. `relative` is a path inside the trace directory. */
  writeArtifact(relative: string, content: string | Uint8Array): void {
    const file = join(this.dir, relative);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
  }

  close(): void {
    if (this.pendingFrame) this.writeFrame(this.pendingFrame);
  }
}

/** The trace directory sits inside the committed cache directory; keep traces out of version control. */
function ensureIgnored(traceRoot: string): void {
  const ignore = join(traceRoot, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '# Run traces are local debugging data, not part of the selector cache.\n*\n');
}

function pruneTraces(root: string, keep: number): void {
  let entries: Array<{ name: string; mtime: number }> = [];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ name: entry.name, mtime: statSync(join(root, entry.name)).mtimeMs }));
  } catch {
    return;
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  for (const entry of entries.slice(Math.max(0, keep))) {
    rmSync(join(root, entry.name), { recursive: true, force: true });
  }
}

/**
 * Where each step's target was the last time the workflow ran. It lets the debugger
 * show "the element was expected here" when a selector stops matching. Local data,
 * kept next to the traces and never committed.
 */
export class RectMemory {
  private readonly file: string;
  private rects: Record<string, Rect> = {};
  private dirty = false;

  constructor(traceRoot: string, workflowSlug: string) {
    this.file = join(traceRoot, `${workflowSlug}.rects.json`);
    try {
      this.rects = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, Rect>;
    } catch {
      this.rects = {};
    }
  }

  get(key: string): Rect | null {
    return this.rects[key] ?? null;
  }

  set(key: string, rect: Rect): void {
    const rounded = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
    if (JSON.stringify(this.rects[key]) !== JSON.stringify(rounded)) {
      this.rects[key] = rounded;
      this.dirty = true;
    }
  }

  flush(): void {
    if (!this.dirty) return;
    try {
      writeAtomic(this.file, `${JSON.stringify(this.rects)}\n`);
    } catch {
      // Losing this hint file is harmless.
    }
  }
}
