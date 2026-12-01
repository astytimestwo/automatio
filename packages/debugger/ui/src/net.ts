import { BRAND, type ControlInput, type EngineEvent, type FrameMeta, REPORT_DATA_ELEMENT, REPORT_DATA_VERSION, ROLE_PARAM, type ReportData, type ServerCommand, TOKEN_PARAM, WS_PATH, WireMessage, decodeFrame, makeControl } from '@selfheal/protocol';
import { type CacheListing, type Store, applyEvent, autoSelect, emptyRun, foldEvents } from './store.ts';

/** The latest screencast frame, kept outside the reactive state: it changes many times a second. */
export interface FrameSink {
  draw(bitmap: ImageBitmap | HTMLImageElement, meta: FrameMeta): void;
  clear(): void;
}

/** The run embedded in the page, when the page is a standalone report. */
function embeddedReport(): ReportData | null {
  const text = document.getElementById(REPORT_DATA_ELEMENT)?.textContent;
  if (!text) return null;
  try {
    const data = JSON.parse(text) as ReportData;
    return data.version === REPORT_DATA_VERSION && Array.isArray(data.events) ? data : null;
  } catch {
    return null;
  }
}

export class Connection {
  private socket: WebSocket | null = null;
  private readonly store: Store;
  /** Set in a standalone report: everything is served from the page itself and nothing is sent anywhere. */
  readonly report: ReportData | null = embeddedReport();
  private sink: FrameSink | null = null;
  private lastFrame: { bitmap: ImageBitmap | HTMLImageElement; meta: FrameMeta } | null = null;
  private decoding = false;
  private pendingFrame: Uint8Array | null = null;
  private retry = 0;

  constructor(store: Store) {
    this.store = store;
  }

  get token(): string {
    return this.store.state.token;
  }

  setSink(sink: FrameSink | null): void {
    this.sink = sink;
    if (sink && this.lastFrame) sink.draw(this.lastFrame.bitmap, this.lastFrame.meta);
  }

  redraw(): void {
    if (this.sink && this.lastFrame) this.sink.draw(this.lastFrame.bitmap, this.lastFrame.meta);
  }

  connect(): void {
    const report = this.report;
    if (report) {
      this.store.update((state) => {
        state.connected = true;
        state.report = { id: report.id, generatedAt: report.generatedAt, frames: report.frames };
        state.caches = report.cache ? [report.cache] : [];
        state.replay = { id: report.id, events: report.events, position: report.events.length, playing: false };
      });
      this.seek(report.events.length);
      return;
    }
    const url = new URL(WS_PATH, location.href);
    url.protocol = 'ws:';
    url.searchParams.set(ROLE_PARAM, 'ui');
    url.searchParams.set(TOKEN_PARAM, this.token);
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.retry = 0;
      this.store.update((state) => {
        state.connected = true;
        state.events = [];
        if (!state.replay) state.run = emptyRun();
      });
    });
    socket.addEventListener('close', () => {
      this.store.update((state) => {
        state.connected = false;
      });
      if (this.retry < 20) setTimeout(() => this.connect(), Math.min(4000, 300 * 2 ** this.retry++));
    });
    socket.addEventListener('message', (message) => {
      if (typeof message.data !== 'string') {
        this.onFrame(new Uint8Array(message.data as ArrayBuffer));
        return;
      }
      let json: unknown;
      try {
        json = JSON.parse(message.data);
      } catch {
        return;
      }
      const parsed = WireMessage.safeParse(json);
      if (!parsed.success) return;
      if (parsed.data.kind === 'event') this.onEvent(parsed.data.event);
      else if (parsed.data.kind === 'server') {
        const server = parsed.data.message;
        this.store.update((state) => {
          switch (server.type) {
            case 'session':
              state.session = server.session;
              break;
            case 'reset':
              state.events = [];
              state.stdio = [];
              state.exit = null;
              state.notice = null;
              if (!state.replay) {
                state.run = emptyRun();
                state.selected = null;
                state.pinned = false;
                this.lastFrame = null;
                this.sink?.clear();
              }
              break;
            case 'stdio':
              state.stdio.push({ stream: server.stream, line: server.line });
              if (state.stdio.length > 500) state.stdio.splice(0, state.stdio.length - 500);
              break;
            case 'exit':
              state.exit = { code: server.code, signal: server.signal };
              break;
            case 'scoreboard':
              state.scoreboard = server.scoreboard;
              break;
            case 'error':
              state.notice = server.message;
              break;
          }
        });
      }
    });
  }

  private onEvent(event: EngineEvent): void {
    this.store.update((state) => {
      state.events.push(event);
      if (state.replay) return;
      applyEvent(state.run, event);
      if (!state.pinned) state.selected = autoSelect(state.run);
      if (event.type === 'heal.started' && !state.pinned) state.tab = 'heal';
      if (event.type === 'output' && !state.pinned && state.run.steps.every((step) => step.heals.length === 0)) state.tab = 'output';
    });
    if (event.type === 'cache' && event.change !== 'fingerprint') void this.loadCaches();
    if (event.type === 'run.finished') void this.loadCaches();
  }

  private onFrame(data: Uint8Array): void {
    if (this.store.state.replay) return;
    // Decode one frame at a time; while decoding, only the newest waiting frame is kept.
    if (this.decoding) {
      this.pendingFrame = data;
      return;
    }
    const decoded = decodeFrame(data);
    if (!decoded) return;
    this.decoding = true;
    createImageBitmap(new Blob([decoded.jpeg as BlobPart], { type: 'image/jpeg' }))
      .then((bitmap) => {
        this.show(bitmap, decoded.header.meta);
      })
      .catch(() => undefined)
      .finally(() => {
        this.decoding = false;
        const next = this.pendingFrame;
        this.pendingFrame = null;
        if (next) this.onFrame(next);
      });
  }

  show(bitmap: ImageBitmap | HTMLImageElement, meta: FrameMeta): void {
    const previous = this.lastFrame?.bitmap;
    this.lastFrame = { bitmap, meta };
    this.sink?.draw(bitmap, meta);
    if (previous && previous !== bitmap && 'close' in previous) previous.close();
    const known = this.store.state.frameMeta;
    if (!known || known.deviceWidth !== meta.deviceWidth || known.deviceHeight !== meta.deviceHeight) {
      this.store.update((state) => {
        state.frameMeta = meta;
      });
    }
    this.store.state.frameCount += 1;
  }

  clearFrame(): void {
    this.lastFrame = null;
    this.sink?.clear();
  }

  control(input: ControlInput): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ kind: 'control', control: makeControl(input) }));
  }

  command(command: ServerCommand): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ kind: 'command', command }));
  }

  // ---------------------------------------------------------------- HTTP API

  async api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), [`x-${BRAND.name}-token`]: this.token } });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return (await response.json()) as T;
  }

  fileUrl(traceId: string, path: string): string {
    if (this.report) return this.report.images[path] ? `data:image/jpeg;base64,${this.report.images[path]}` : '';
    return `/api/traces/${encodeURIComponent(traceId)}/file?path=${encodeURIComponent(path)}&${TOKEN_PARAM}=${this.token}`;
  }

  async text(traceId: string, path: string): Promise<string> {
    if (this.report) return this.report.texts[path] ?? '';
    const response = await fetch(this.fileUrl(traceId, path));
    return response.ok ? response.text() : '';
  }

  async loadCaches(): Promise<void> {
    if (this.report) return;
    try {
      const result = await this.api<{ caches: CacheListing[] }>('/api/cache');
      this.store.update((state) => {
        state.caches = result.caches;
      });
    } catch {
      // The Cache tab simply stays as it was.
    }
  }

  async deleteCacheEntry(file: string, key: string, what: 'heal' | 'entry' | 'handler'): Promise<void> {
    await this.api(`/api/cache?file=${encodeURIComponent(file)}&key=${encodeURIComponent(key)}&what=${what}`, { method: 'DELETE' });
    await this.loadCaches();
  }

  async loadTraces(): Promise<void> {
    if (this.report) return;
    try {
      const result = await this.api<{ traces: AppTraces }>('/api/traces');
      this.store.update((state) => {
        state.traces = result.traces;
      });
    } catch {
      // No traces yet.
    }
  }

  // ---------------------------------------------------------------- replay

  async openTrace(id: string): Promise<void> {
    const result = await this.api<{ id: string; events: EngineEvent[] }>(`/api/traces/${encodeURIComponent(id)}/events`);
    this.clearFrame();
    this.store.update((state) => {
      state.replay = { id: result.id, events: result.events, position: result.events.length, playing: false };
      state.view = 'run';
      state.pinned = false;
    });
    this.seek(result.events.length);
  }

  closeTrace(): void {
    this.clearFrame();
    this.store.update((state) => {
      state.replay = null;
      state.run = foldEvents(state.events);
      state.selected = autoSelect(state.run);
      state.pinned = false;
    });
  }

  /** Moves the replay to "the first `position` events have happened". */
  seek(position: number): void {
    const replay = this.store.state.replay;
    if (!replay) return;
    const clamped = Math.max(0, Math.min(replay.events.length, Math.round(position)));
    this.store.update((state) => {
      if (!state.replay) return;
      state.replay.position = clamped;
      state.run = foldEvents(state.replay.events, clamped);
      if (!state.pinned) state.selected = autoSelect(state.run);
    });
    // The newest frame at or before this point.
    for (let i = clamped - 1; i >= 0; i--) {
      const event = replay.events[i]!;
      if (event.type === 'frame' && event.file) {
        // In a report, frames that were left out to keep the file small have no image.
        if (this.report && !this.report.images[event.file]) continue;
        const image = new Image();
        const meta = event.meta;
        image.onload = () => {
          if (this.store.state.replay?.id === replay.id) this.show(image, meta);
        };
        image.src = this.fileUrl(replay.id, event.file);
        return;
      }
    }
    this.clearFrame();
  }
}

type AppTraces = import('@selfheal/protocol').TraceSummary[];
