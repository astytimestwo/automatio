import type { FrameMeta } from '@selfheal/protocol';
import type { CdpSession } from './driver.ts';

export interface ScreencastOptions {
  quality: number;
  maxWidth?: number;
  maxHeight?: number;
}

/**
 * The live view: `Page.startScreencast` with JPEG frames.
 *
 * Every frame is acknowledged, or Chromium stops sending. Frames only arrive when
 * the page changes visually, so consumers hold on to the last one.
 *
 * `hold(true)` drops frames instead of forwarding them. The healer uses it for the
 * few milliseconds its numbered marks are on the page, and the engine uses it while
 * a secret value is visible in a field that does not hide its own text.
 */
export class Screencast {
  private readonly session: CdpSession;
  private readonly onFrame: (frame: { frame: number; ts: number; meta: FrameMeta; jpeg: Uint8Array }) => void;
  private running = false;
  private held = 0;
  private count = 0;
  /** Decides per frame whether it may be shown. Async, because it may need to ask the page. */
  private gate: ((capturedAtMs: number) => Promise<boolean>) | null = null;
  private readonly handler = (event: any) => void this.handle(event);

  constructor(session: CdpSession, onFrame: (frame: { frame: number; ts: number; meta: FrameMeta; jpeg: Uint8Array }) => void) {
    this.session = session;
    this.onFrame = onFrame;
  }

  setGate(gate: ((capturedAtMs: number) => Promise<boolean>) | null): void {
    this.gate = gate;
  }

  async start(options: ScreencastOptions): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.session.on('Page.screencastFrame', this.handler);
    const params: Record<string, unknown> = { format: 'jpeg', quality: options.quality, everyNthFrame: 1 };
    if (options.maxWidth) params.maxWidth = options.maxWidth;
    if (options.maxHeight) params.maxHeight = options.maxHeight;
    await this.session.send('Page.startScreencast', params);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.session.off('Page.screencastFrame', this.handler);
    try {
      await this.session.send('Page.stopScreencast');
    } catch {
      // The page may already be closed.
    }
  }

  hold(on: boolean): void {
    this.held = Math.max(0, this.held + (on ? 1 : -1));
  }

  private async handle(event: any): Promise<void> {
    // Acknowledge first: the stream stalls on an unacknowledged frame.
    try {
      await this.session.send('Page.screencastFrameAck', { sessionId: event.sessionId });
    } catch {
      return;
    }
    if (!this.running || this.held > 0) return;
    if (this.gate) {
      let allowed = false;
      try {
        // CDP reports when the frame was produced, in seconds since the epoch.
        const captured = Number(event.metadata?.timestamp ?? 0) * 1000;
        allowed = await this.gate(captured > 0 ? captured : Date.now());
      } catch {
        allowed = false;
      }
      if (!allowed || this.held > 0) return;
    }
    const metadata = event.metadata ?? {};
    const meta: FrameMeta = {
      deviceWidth: Number(metadata.deviceWidth ?? 0),
      deviceHeight: Number(metadata.deviceHeight ?? 0),
      offsetTop: Number(metadata.offsetTop ?? 0),
      pageScaleFactor: Number(metadata.pageScaleFactor ?? 1),
      scrollOffsetX: Number(metadata.scrollOffsetX ?? 0),
      scrollOffsetY: Number(metadata.scrollOffsetY ?? 0),
    };
    this.onFrame({ frame: this.count++, ts: Date.now(), meta, jpeg: Buffer.from(String(event.data), 'base64') });
  }
}
