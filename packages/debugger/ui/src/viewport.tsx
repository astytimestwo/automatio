import { type FrameMeta, Modifier, canvasToViewport, layoutFrame, viewportRectToCanvas } from '@selfheal/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Connection } from './net.ts';
import type { AppState, OverlayBox } from './store.ts';

const HUMAN_STATES = new Set(['awaiting-human', 'human-control']);

function modifiers(event: MouseEvent | KeyboardEvent | WheelEvent): number {
  return (event.altKey ? Modifier.Alt : 0) | (event.ctrlKey ? Modifier.Ctrl : 0) | (event.metaKey ? Modifier.Meta : 0) | (event.shiftKey ? Modifier.Shift : 0);
}

const BUTTONS = ['left', 'middle', 'right'] as const;

/** The frame is fitted to the pane's width and pinned to its top, like a device view in DevTools. */
function fit(meta: Pick<FrameMeta, 'deviceWidth' | 'deviceHeight'>, width: number, height: number) {
  const layout = layoutFrame(meta, width, height);
  return { ...layout, offsetY: 0 };
}

function Box({ box, layout, healing }: { box: OverlayBox; layout: ReturnType<typeof layoutFrame>; healing: boolean }) {
  if (!box.rect) return null;
  const rect = viewportRectToCanvas(layout, box.rect);
  const pad = 3;
  const style = { transform: `translate(${rect.x - pad}px, ${rect.y - pad}px)`, width: `${Math.max(8, rect.width + pad * 2)}px`, height: `${Math.max(8, rect.height + pad * 2)}px` };
  const label = box.state === 'healing' ? 'Self-healing…' : box.state === 'failed' ? (box.kind === 'expected' ? 'Expected here' : 'Selector failed') : box.state === 'healed' ? 'Healed' : box.state === 'gated' ? 'Waiting for you' : box.kind === 'blocker' ? (box.state === 'dismissed' ? 'Dismissed' : 'Blocker') : null;
  return (
    <div class={`box box-${box.kind} is-${box.state}${healing && box.state === 'healing' ? ' is-busy' : ''}`} style={style} data-state={box.state} data-kind={box.kind}>
      {label && <span class="box-label">{label}</span>}
    </div>
  );
}

/**
 * The live view: screencast frames drawn to a canvas, with the engine's target
 * rectangles in a layer above it. Nothing is ever injected into the automated page;
 * the overlay exists only here.
 */
export function Viewport({ state, connection }: { state: AppState; connection: Connection }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const metaRef = useRef<FrameMeta | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [hasFrame, setHasFrame] = useState(false);
  const run = state.run;
  const human = HUMAN_STATES.has(run.state) && !state.replay;

  // Keep the canvas the size of its container, in device pixels.
  useEffect(() => {
    const element = frameRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const rect = element.getBoundingClientRect();
      setSize({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.width === 0) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.width * ratio);
    canvas.height = Math.round(size.height * ratio);
    const context = canvas.getContext('2d');
    if (!context) return;
    connection.setSink({
      draw(bitmap, meta) {
        metaRef.current = meta;
        const layout = fit(meta, size.width, size.height);
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
        context.clearRect(0, 0, size.width, size.height);
        context.imageSmoothingQuality = 'high';
        context.drawImage(bitmap, layout.offsetX, layout.offsetY, layout.width, layout.height);
        setHasFrame(true);
      },
      clear() {
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, canvas.width, canvas.height);
        setHasFrame(false);
      },
    });
    return () => connection.setSink(null);
  }, [size.width, size.height, connection]);

  const meta = state.frameMeta ?? { deviceWidth: run.viewport.width, deviceHeight: run.viewport.height };
  const layout = fit(meta, Math.max(1, size.width), Math.max(1, size.height));

  // ---- human input: only while a human has control
  const point = (event: MouseEvent) => {
    const canvas = canvasRef.current;
    const current = metaRef.current;
    if (!canvas || !current) return null;
    const bounds = canvas.getBoundingClientRect();
    return canvasToViewport(fit(current, bounds.width, bounds.height), current, event.clientX - bounds.left, event.clientY - bounds.top);
  };
  const lastMove = useRef(0);
  const onMouse = (action: 'move' | 'down' | 'up') => (event: MouseEvent) => {
    if (!human) return;
    const at = point(event);
    if (!at) return;
    if (action === 'move') {
      const now = performance.now();
      if (now - lastMove.current < 24) return;
      lastMove.current = now;
    } else {
      event.preventDefault();
      canvasRef.current?.focus();
    }
    connection.control({ type: 'input.mouse', action, x: at.x, y: at.y, button: action === 'move' ? 'none' : (BUTTONS[event.button] ?? 'left'), buttons: event.buttons, clickCount: action === 'move' ? 0 : Math.max(1, event.detail), modifiers: modifiers(event) });
  };
  const onWheel = (event: WheelEvent) => {
    if (!human) return;
    const at = point(event);
    if (!at) return;
    event.preventDefault();
    connection.control({ type: 'input.wheel', x: at.x, y: at.y, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiers(event) });
  };
  const onKey = (action: 'down' | 'up') => (event: KeyboardEvent) => {
    if (!human) return;
    // Paste arrives through the paste event, as text.
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return;
    event.preventDefault();
    event.stopPropagation();
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
    const text = action === 'down' && plain ? (event.key.length === 1 ? event.key : event.key === 'Enter' ? '\r' : null) : null;
    connection.control({ type: 'input.key', action, key: event.key, code: event.code, text, keyCode: event.keyCode, modifiers: modifiers(event), repeat: event.repeat });
  };
  const onPaste = (event: ClipboardEvent) => {
    if (!human) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    event.preventDefault();
    if (text) connection.control({ type: 'input.text', text });
  };

  useEffect(() => {
    if (human) canvasRef.current?.focus();
  }, [human]);

  const healingStep = run.steps.find((step) => step && step.status === 'healing');
  const healing = healingStep !== undefined;
  // When the engine does not know where the element used to be, the whole page carries the state.
  const boxless = run.target === null || run.target.rect === null;
  const pageState = healing && boxless ? 'healing' : run.target && run.target.rect === null && run.target.state === 'failed' ? 'failed' : '';
  const gateStep = run.state === 'awaiting-human' && run.stateIndex !== null ? run.steps[run.stateIndex] : null;
  const session = state.session;

  return (
    <section class={`viewport${human ? ' is-human' : ''}`} aria-label="Live browser view">
      {human && (
        <div class="banner banner-human" role="status">
          <div class="banner-text">
            <span class="banner-kicker">{run.state === 'awaiting-human' ? 'Waiting for you' : 'You have control'}</span>
            <span class="banner-next">{run.state === 'awaiting-human' ? (run.stateDetail ?? 'The engine has stopped.') : 'The engine is paused. Click and type in the page below.'}</span>
            {gateStep?.gate && <span class="banner-why">{gateStep.gate.detail}</span>}
          </div>
          <div class="banner-actions">
            <button class="btn btn-human" onClick={() => connection.control({ type: 'handback' })} title="Give control back to the engine (H)">
              Hand Back
            </button>
            {run.state === 'awaiting-human' && (
              <button class="btn" onClick={() => connection.control({ type: 'skip' })} title="Do not perform this step; continue with the next one">
                Skip step
              </button>
            )}
            <button class="btn btn-danger" onClick={() => connection.control({ type: 'abort' })}>
              Abort
            </button>
          </div>
        </div>
      )}
      <div class="view-head pane-head">
        <span class="view-url mono" title={run.url ?? ''}>{run.url ? run.url.replace(/^https?:\/\//, '') : 'No page yet'}</span>
        {state.frameMeta && (
          <span class="pane-count mono">
            {state.frameMeta.deviceWidth} × {state.frameMeta.deviceHeight}
          </span>
        )}
      </div>
      <div class="page-stage">
      <div class="frame" ref={frameRef} style={{ '--ratio': String((state.frameMeta?.deviceWidth ?? 1280) / (state.frameMeta?.deviceHeight ?? 720)) }}>
        <canvas
          ref={canvasRef}
          tabIndex={human ? 0 : -1}
          style={{ width: `${size.width}px`, height: `${size.height}px` }}
          onMouseMove={onMouse('move')}
          onMouseDown={onMouse('down')}
          onMouseUp={onMouse('up')}
          onWheel={onWheel}
          onKeyDown={onKey('down')}
          onKeyUp={onKey('up')}
          onPaste={onPaste}
          onContextMenu={(event) => human && event.preventDefault()}
          aria-label={human ? 'Automated page. You have control: click and type here.' : 'Automated page'}
        />
        {hasFrame && (
          <div class="overlay" aria-hidden="true">
            <div class={`page-edge${pageState ? ` is-${pageState}` : ''}`} style={{ left: `${layout.offsetX}px`, top: `${layout.offsetY}px`, width: `${layout.width}px`, height: `${layout.height}px` }}>
              {pageState === 'healing' && (
                <>
                  <span class="page-chip">Self-healing · looking for “{healingStep?.intent}”</span>
                </>
              )}
              {pageState === 'failed' && <span class="page-chip chip-bad">Selector failed</span>}
            </div>
            {run.blocker && <Box key="blocker" box={run.blocker} layout={layout} healing={healing} />}
            {run.target && <Box key="target" box={run.target} layout={layout} healing={healing} />}
          </div>
        )}
        {!hasFrame && (
          <div class="empty">
            {state.replay ? (
              <p>No frame was saved before this point.</p>
            ) : session?.script ? (
              <>
                <p class="empty-title">No run yet</p>
                <p>
                  Press <kbd>R</kbd> or <b>Run</b> to start <code>{session.script.split('/').pop()}</code>.
                </p>
                {session.healing.available ? null : <p class="empty-note">Healing is unavailable: {session.healing.reason}. Steps that fail will not be repaired.</p>}
              </>
            ) : (
              <p>Open a trace from the Traces menu.</p>
            )}
          </div>
        )}
      </div>
      </div>
      {state.replay && <Scrubber state={state} connection={connection} />}
    </section>
  );
}

function Scrubber({ state, connection }: { state: AppState; connection: Connection }) {
  const replay = state.replay!;
  const total = replay.events.length;
  const first = replay.events[0]?.ts ?? 0;
  const at = replay.events[Math.max(0, replay.position - 1)]?.ts ?? first;
  const last = replay.events[total - 1]?.ts ?? first;

  // Playback at recorded speed, with long pauses shortened.
  useEffect(() => {
    if (!replay.playing) return;
    if (replay.position >= total) {
      connection.seek(0);
      return;
    }
    const current = replay.events[Math.max(0, replay.position - 1)]?.ts ?? first;
    const next = replay.events[replay.position]?.ts ?? current;
    const timer = setTimeout(() => connection.seek(replay.position + 1), Math.max(0, Math.min(400, next - current)));
    return () => clearTimeout(timer);
  }, [replay.playing, replay.position]);

  useEffect(() => {
    if (replay.playing && replay.position >= total) state.replay && (state.replay.playing = false);
  }, [replay.position]);

  const toggle = () => {
    if (!state.replay) return;
    if (!replay.playing && replay.position >= total) connection.seek(0);
    state.replay.playing = !replay.playing;
    connection.seek(state.replay.position);
  };
  const seconds = (value: number) => `${((value - first) / 1000).toFixed(1)}s`;
  return (
    <div class="scrubber">
      <button class="btn btn-icon" onClick={toggle} title={replay.playing ? 'Pause playback' : 'Play'} aria-label={replay.playing ? 'Pause playback' : 'Play'}>
        {replay.playing ? '❚❚' : '▶'}
      </button>
      <input type="range" min={0} max={total} value={replay.position} onInput={(event) => connection.seek(Number((event.target as HTMLInputElement).value))} aria-label="Position in the trace" />
      <span class="scrub-time">
        {seconds(at)} / {seconds(last)}
      </span>
      <span class="scrub-count">
        event {replay.position} of {total}
      </span>
    </div>
  );
}
