import type { Control } from '@selfheal/protocol';
import type { CdpSession } from './driver.ts';

/**
 * Human input during takeover. The debugger UI maps canvas coordinates to viewport
 * coordinates; this module turns the resulting controls into CDP Input calls.
 *
 * The engine only calls `dispatch` while a human has control, so there is never more
 * than one writer. Input payloads are not logged: they may be a password.
 */
export function toCdpInput(control: Control): { method: string; params: Record<string, unknown> } | null {
  switch (control.type) {
    case 'input.mouse':
      return {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: control.action === 'down' ? 'mousePressed' : control.action === 'up' ? 'mouseReleased' : 'mouseMoved',
          x: control.x,
          y: control.y,
          button: control.button,
          buttons: control.buttons,
          clickCount: control.action === 'move' ? 0 : Math.max(1, control.clickCount),
          modifiers: control.modifiers,
        },
      };
    case 'input.wheel':
      return {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseWheel', x: control.x, y: control.y, deltaX: control.deltaX, deltaY: control.deltaY, modifiers: control.modifiers, button: 'none' },
      };
    case 'input.key': {
      const hasText = control.text !== null && control.text !== '';
      const params: Record<string, unknown> = {
        // A key that produces text is sent as `keyDown` with the text, which also inserts it.
        type: control.action === 'up' ? 'keyUp' : hasText ? 'keyDown' : 'rawKeyDown',
        key: control.key,
        code: control.code,
        windowsVirtualKeyCode: control.keyCode,
        nativeVirtualKeyCode: control.keyCode,
        modifiers: control.modifiers,
        autoRepeat: control.repeat,
      };
      if (control.action === 'down' && hasText) {
        params.text = control.text;
        params.unmodifiedText = control.text;
      }
      return { method: 'Input.dispatchKeyEvent', params };
    }
    case 'input.text':
      return { method: 'Input.insertText', params: { text: control.text } };
    default:
      return null;
  }
}

export class InputDispatcher {
  private readonly session: CdpSession;
  private chain: Promise<void> = Promise.resolve();
  /** Number of input events forwarded, for the trace. Their content is never recorded. */
  count = 0;

  constructor(session: CdpSession) {
    this.session = session;
  }

  /** Dispatches in arrival order. Errors (a page mid-navigation) are dropped: the next frame shows the truth. */
  dispatch(control: Control): void {
    const call = toCdpInput(control);
    if (!call) return;
    this.count += 1;
    this.chain = this.chain.then(() => this.session.send(call.method, call.params).then(
      () => undefined,
      () => undefined,
    ));
  }

  settled(): Promise<void> {
    return this.chain;
  }
}
