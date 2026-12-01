import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canvasToViewport, decodeFrame, encodeFrame, layoutFrame, makeControl, viewportRectToCanvas } from '@selfheal/protocol';
import { toCdpInput } from 'selfheal';

test('a frame is letterboxed into the canvas and points map back to the viewport', () => {
  const meta = { deviceWidth: 1280, deviceHeight: 720 };
  const layout = layoutFrame(meta, 640, 480);
  assert.equal(layout.scale, 0.5);
  assert.deepEqual([layout.offsetX, layout.offsetY, layout.width, layout.height], [0, 60, 640, 360]);
  assert.deepEqual(canvasToViewport(layout, meta, 320, 240), { x: 640, y: 360 });
  assert.deepEqual(canvasToViewport(layout, meta, 0, 60), { x: 0, y: 0 });
  assert.equal(canvasToViewport(layout, meta, 320, 20), null, 'a point in the letterbox bar is outside the page');
});

test('mapping works for a non-default viewport', () => {
  const meta = { deviceWidth: 1024, deviceHeight: 640 };
  const layout = layoutFrame(meta, 900, 700);
  const point = canvasToViewport(layout, meta, layout.offsetX + 512 * layout.scale, layout.offsetY + 320 * layout.scale);
  assert.deepEqual(point, { x: 512, y: 320 });
  const rect = viewportRectToCanvas(layout, { x: 100, y: 50, width: 200, height: 40 });
  assert.ok(Math.abs(rect.x - (layout.offsetX + 100 * layout.scale)) < 1e-9);
  assert.ok(Math.abs(rect.width - 200 * layout.scale) < 1e-9);
  // Round trip through both mappings.
  const back = canvasToViewport(layout, meta, rect.x, rect.y);
  assert.deepEqual(back, { x: 100, y: 50 });
});

test('frames survive encoding and reject garbage', () => {
  const header = { runId: 'r', frame: 7, ts: 123, meta: { deviceWidth: 800, deviceHeight: 600, offsetTop: 0, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 40 } };
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const decoded = decodeFrame(encodeFrame(header, jpeg));
  assert.deepEqual(decoded?.header, header);
  assert.deepEqual(Array.from(decoded!.jpeg), Array.from(jpeg));
  assert.equal(decodeFrame(new Uint8Array([1, 2, 3])), null);
  assert.equal(decodeFrame(new TextEncoder().encode('NOPE0000{}')), null);
});

test('human input becomes CDP input calls', () => {
  const down = toCdpInput(makeControl({ type: 'input.mouse', action: 'down', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 }));
  assert.deepEqual(down, { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1, modifiers: 0 } });
  const move = toCdpInput(makeControl({ type: 'input.mouse', action: 'move', x: 1, y: 2, button: 'none', buttons: 0, clickCount: 0, modifiers: 0 }));
  assert.equal(move?.params.type, 'mouseMoved');
  const wheel = toCdpInput(makeControl({ type: 'input.wheel', x: 5, y: 6, deltaX: 0, deltaY: 120, modifiers: 0 }));
  assert.equal(wheel?.params.type, 'mouseWheel');
  const key = toCdpInput(makeControl({ type: 'input.key', action: 'down', key: 'a', code: 'KeyA', text: 'a', keyCode: 65, modifiers: 0, repeat: false }));
  assert.equal(key?.params.type, 'keyDown');
  assert.equal(key?.params.text, 'a');
  const enter = toCdpInput(makeControl({ type: 'input.key', action: 'down', key: 'ArrowDown', code: 'ArrowDown', text: null, keyCode: 40, modifiers: 0, repeat: false }));
  assert.equal(enter?.params.type, 'rawKeyDown');
  assert.equal('text' in enter!.params, false);
  assert.deepEqual(toCdpInput(makeControl({ type: 'input.text', text: 'pasted' })), { method: 'Input.insertText', params: { text: 'pasted' } });
  assert.equal(toCdpInput(makeControl({ type: 'pause' })), null);
});
