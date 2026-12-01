import { type Control, type EngineEvent, PROTOCOL_VERSION, ROLE_PARAM, TOKEN_PARAM, WireMessage, encodeFrame } from '@selfheal/protocol';
import type { EventConsumer, Frame } from './bus.ts';

/**
 * The engine's connection to a local debugger. It forwards events and screencast
 * frames and receives controls. It uses the WebSocket client built into Node, so
 * the library needs no extra dependency for it.
 */
export class DebuggerClient implements EventConsumer {
  readonly name = 'debugger';
  private readonly socket: WebSocket;
  private readonly onControl: (control: Control) => void;
  private open = false;
  /** Frames are dropped, not queued, when the socket is backed up: a stale frame is worthless. */
  private static readonly MAX_BUFFERED = 4 * 1024 * 1024;

  private constructor(socket: WebSocket, onControl: (control: Control) => void) {
    this.socket = socket;
    this.onControl = onControl;
  }

  /** Resolves with a connected client, or null when the debugger cannot be reached. A debugger is never required. */
  static connect(url: string, token: string | undefined, onControl: (control: Control) => void, onClose: () => void, timeoutMs = 3000): Promise<DebuggerClient | null> {
    return new Promise((resolve) => {
      let settled = false;
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        resolve(null);
        return;
      }
      target.searchParams.set(ROLE_PARAM, 'engine');
      if (token) target.searchParams.set(TOKEN_PARAM, token);
      let socket: WebSocket;
      try {
        socket = new WebSocket(target);
      } catch {
        resolve(null);
        return;
      }
      socket.binaryType = 'arraybuffer';
      const client = new DebuggerClient(socket, onControl);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // Nothing to clean up.
        }
        resolve(null);
      }, timeoutMs);
      socket.addEventListener('open', () => {
        client.open = true;
        socket.send(JSON.stringify({ kind: 'hello', v: PROTOCOL_VERSION, role: 'engine', pid: process.pid }));
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(client);
        }
      });
      socket.addEventListener('message', (message) => {
        if (typeof message.data !== 'string') return;
        let json: unknown;
        try {
          json = JSON.parse(message.data);
        } catch {
          return;
        }
        const parsed = WireMessage.safeParse(json);
        if (parsed.success && parsed.data.kind === 'control') client.onControl(parsed.data.control);
      });
      const closed = () => {
        const wasOpen = client.open;
        client.open = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        } else if (wasOpen) {
          onClose();
        }
      };
      socket.addEventListener('close', closed);
      socket.addEventListener('error', closed);
    });
  }

  get connected(): boolean {
    return this.open;
  }

  onEvent(event: EngineEvent): void {
    if (!this.open) return;
    try {
      this.socket.send(JSON.stringify({ kind: 'event', event }));
    } catch {
      this.open = false;
    }
  }

  onFrame(frame: Frame): void {
    if (!this.open || this.socket.bufferedAmount > DebuggerClient.MAX_BUFFERED) return;
    try {
      this.socket.send(encodeFrame({ runId: frame.runId, frame: frame.frame, ts: frame.ts, meta: frame.meta }, frame.jpeg));
    } catch {
      this.open = false;
    }
  }

  async close(): Promise<void> {
    if (!this.open) return;
    // Give queued messages a moment to leave before the process exits.
    const deadline = Date.now() + 1500;
    while (this.socket.bufferedAmount > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    this.open = false;
    try {
      this.socket.close(1000);
    } catch {
      // Already closed.
    }
  }
}
