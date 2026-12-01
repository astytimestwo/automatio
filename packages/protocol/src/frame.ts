import { z } from 'zod';
import { FrameMeta } from './events.ts';

/**
 * Screencast frames travel as binary WebSocket messages:
 *
 *   bytes 0..3   magic "SHF1"
 *   bytes 4..7   header length N, unsigned 32-bit big-endian
 *   bytes 8..8+N header, UTF-8 JSON (FrameHeader)
 *   rest         JPEG data
 */
export const FRAME_MAGIC = 'SHF1';

export const FrameHeader = z.object({
  runId: z.string(),
  frame: z.number().int(),
  ts: z.number(),
  meta: FrameMeta,
});
export type FrameHeader = z.infer<typeof FrameHeader>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeFrame(header: FrameHeader, jpeg: Uint8Array): Uint8Array<ArrayBuffer> {
  const head = encoder.encode(JSON.stringify(header));
  const out = new Uint8Array(8 + head.length + jpeg.length);
  out.set(encoder.encode(FRAME_MAGIC), 0);
  new DataView(out.buffer).setUint32(4, head.length, false);
  out.set(head, 8);
  out.set(jpeg, 8 + head.length);
  return out;
}

export function decodeFrame(data: Uint8Array): { header: FrameHeader; jpeg: Uint8Array } | null {
  if (data.length < 8) return null;
  if (decoder.decode(data.subarray(0, 4)) !== FRAME_MAGIC) return null;
  const headLength = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(4, false);
  if (8 + headLength > data.length) return null;
  let json: unknown;
  try {
    json = JSON.parse(decoder.decode(data.subarray(8, 8 + headLength)));
  } catch {
    return null;
  }
  const parsed = FrameHeader.safeParse(json);
  if (!parsed.success) return null;
  return { header: parsed.data, jpeg: data.subarray(8 + headLength) };
}

/** Where a frame is drawn inside a canvas of a given size (letterboxed, aspect kept). */
export interface FrameLayout {
  /** Canvas pixels per viewport CSS pixel. */
  scale: number;
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export function layoutFrame(meta: Pick<FrameMeta, 'deviceWidth' | 'deviceHeight'>, canvasWidth: number, canvasHeight: number): FrameLayout {
  const scale = Math.min(canvasWidth / meta.deviceWidth, canvasHeight / meta.deviceHeight);
  const width = meta.deviceWidth * scale;
  const height = meta.deviceHeight * scale;
  return { scale, width, height, offsetX: (canvasWidth - width) / 2, offsetY: (canvasHeight - height) / 2 };
}

/** Canvas point → viewport CSS pixels. Returns null outside the frame. */
export function canvasToViewport(layout: FrameLayout, meta: Pick<FrameMeta, 'deviceWidth' | 'deviceHeight'>, canvasX: number, canvasY: number): { x: number; y: number } | null {
  const x = (canvasX - layout.offsetX) / layout.scale;
  const y = (canvasY - layout.offsetY) / layout.scale;
  if (x < 0 || y < 0 || x > meta.deviceWidth || y > meta.deviceHeight) return null;
  return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
}

/** Viewport rectangle → canvas rectangle, for the overlay layer. */
export function viewportRectToCanvas(layout: FrameLayout, rect: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
  return {
    x: layout.offsetX + rect.x * layout.scale,
    y: layout.offsetY + rect.y * layout.scale,
    width: rect.width * layout.scale,
    height: rect.height * layout.scale,
  };
}
