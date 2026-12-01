import { BRAND, TOKEN_PARAM, formatDuration, formatUsd } from '@selfheal/protocol';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChaosView } from './chaos.tsx';
import { Inspector } from './inspector.tsx';
import { Connection } from './net.ts';
import { type AppState, type StepView, Store, type Tab } from './store.ts';
import { Viewport } from './viewport.tsx';

const params = new URLSearchParams(location.search);
const store = new Store(params.get(TOKEN_PARAM) ?? '');
const connection = new Connection(store);
if (!connection.report) document.title = `${BRAND.title} debugger`;

const STATE_LABEL: Record<string, string> = {
  idle: 'Idle',
  running: 'Running',
  paused: 'Paused',
  'awaiting-human': 'Waiting for you',
  'human-control': 'You have control',
  finished: 'Passed',
  failed: 'Failed',
  aborted: 'Aborted',
};

function elapsed(state: AppState): number {
  const run = state.run;
  if (run.startedAt === null) return 0;
  if (run.finished) return run.finished.durationMs;
  if (state.replay) return Math.max(0, run.lastTs - run.startedAt);
  return Math.max(0, state.now - run.startedAt);
}

function clock(msValue: number): string {
  const total = msValue / 1000;
  const minutes = Math.floor(total / 60);
  return `${String(minutes).padStart(2, '0')}:${(total - minutes * 60).toFixed(1).padStart(4, '0')}`;
}

function StatusIcon({ status }: { status: StepView['status'] }) {
  switch (status) {
    case 'running':
      return <span class="ico ico-run" aria-label="running" />;
    case 'healing':
      return <span class="ico ico-heal" aria-label="self-healing" />;
    case 'gated':
      return (
        <span class="ico ico-lock" aria-label="waiting for a human">
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
            <rect x="2.5" y="5.5" width="7" height="5" rx="1" fill="currentColor" />
            <path d="M4 5.5V4a2 2 0 0 1 4 0v1.5" fill="none" stroke="currentColor" stroke-width="1.2" />
          </svg>
        </span>
      );
    case 'passed':
      return <span class="ico ico-ok" aria-label="passed">✓</span>;
    case 'healed':
      return <span class="ico ico-ok ico-healed" aria-label="healed">✓</span>;
    case 'human':
      return <span class="ico ico-human" aria-label="completed by a human">✓</span>;
    case 'failed':
      return <span class="ico ico-bad" aria-label="failed">✗</span>;
    case 'skipped':
      return <span class="ico ico-skip" aria-label="skipped">–</span>;
  }
}

function StepRow({ step, selected, onSelect }: { step: StepView; selected: boolean; onSelect: () => void }) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  const healedCost = step.costUsd > 0 ? ` · ${formatUsd(step.costUsd)}` : '';
  return (
    <li ref={ref} class={`step is-${step.status}${selected ? ' is-selected' : ''}`} aria-current={selected ? 'true' : undefined}>
      <button class="step-btn" onClick={onSelect}>
        <span class="step-ico">
          <StatusIcon status={step.status} />
        </span>
        <span class="step-main">
          <span class="step-line">
            <span class="step-n">{step.index + 1}</span>
            <span class="step-intent">{step.intent}</span>
            {step.wasGated && step.status !== 'gated' && (
              <span class="step-lock" title="This step was gated for a human">
                <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                  <rect x="2.5" y="5.5" width="7" height="5" rx="1" fill="currentColor" />
                  <path d="M4 5.5V4a2 2 0 0 1 4 0v1.5" fill="none" stroke="currentColor" stroke-width="1.2" />
                </svg>
              </span>
            )}
          </span>
          <span class="step-sub">
            <span class="step-action">{step.action}</span>
            {step.status === 'healing' && <span class="step-note note-heal">Selector failed → Self-healing</span>}
            {step.status === 'gated' && <span class="step-note note-human">Waiting for you</span>}
            {step.status === 'healed' && (
              <>
                <span class="tag tag-ok">healed</span>
                <span class="step-note">
                  {step.recoveryMs !== null ? formatDuration(step.recoveryMs) : ''}
                  {healedCost}
                </span>
              </>
            )}
            {step.status === 'human' && <span class="tag tag-human">done by you</span>}
            {step.status !== 'healed' && step.resolvedBy === 'cache' && <span class="tag">cached heal</span>}
            {step.handlerFired && <span class="tag">handler</span>}
            {step.status === 'failed' && <span class="step-note note-bad">{step.error ?? step.failure?.message ?? 'failed'}</span>}
            {(step.status === 'passed' || step.status === 'running' || step.status === 'skipped') && step.selector && <span class="step-selector mono">{step.selector}</span>}
          </span>
        </span>
        <span class="step-time mono">{step.durationMs !== null ? formatDuration(step.durationMs) : ''}</span>
      </button>
    </li>
  );
}

function TracesMenu({ state }: { state: AppState }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) void connection.loadTraces();
  }, [open]);
  return (
    <div class="menu-anchor">
      <button class={`btn btn-quiet${open ? ' is-open' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open}>
        Traces
      </button>
      {open && (
        <div class="menu" role="menu">
          {state.traces.length === 0 && <div class="menu-empty">No saved runs yet.</div>}
          {state.traces.slice(0, 30).map((trace) => (
            <button
              key={trace.id}
              role="menuitem"
              class="menu-item"
              onClick={() => {
                setOpen(false);
                void connection.openTrace(trace.id);
              }}
            >
              <span class={`dot ${trace.status === 'passed' ? 'dot-ok' : 'dot-bad'}`} />
              <span class="menu-main">
                {trace.workflow}
                <span class="menu-sub mono">
                  {new Date(trace.startedAt).toLocaleString()} · {trace.steps} steps · {trace.heals} heals · {formatUsd(trace.costUsd)}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function App() {
  const [, bump] = useState(0);
  useEffect(() => store.subscribe(() => bump((value) => value + 1)), []);
  const state = store.state;
  const run = state.run;
  const session = state.session;
  const replay = state.replay;
  const report = state.report;
  const live = !replay;
  const healing = run.steps.some((step) => step && step.status === 'healing');
  const human = run.state === 'awaiting-human' || run.state === 'human-control';
  const active = live && session?.engineConnected === true && (run.state === 'running' || run.state === 'paused' || human);

  // A ticking clock while a live run is in progress.
  useEffect(() => {
    if (!live || run.startedAt === null || run.finished) return;
    const timer = setInterval(() => store.update((next) => void (next.now = Date.now())), 100);
    return () => clearInterval(timer);
  }, [live, run.startedAt, run.finished !== null]);

  const select = (index: number | null, pinned = true) =>
    store.update((next) => {
      next.selected = index;
      next.pinned = pinned;
    });
  const setTab = (tab: Tab) => store.update((next) => void (next.tab = tab));
  const doRun = () => {
    if (replay) connection.closeTrace();
    connection.command({ type: 'run' });
  };
  const togglePause = () => connection.control({ type: run.state === 'paused' ? 'resume' : 'pause' });

  // Keyboard shortcuts. They stay out of the way while a human is typing into the page.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'CANVAS' || target.isContentEditable)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const current = store.state;
      const steps = current.run.steps.filter(Boolean);
      const key = event.key.toLowerCase();
      // A report has nothing to run, control or switch to.
      if (current.report && ['r', 'p', 't', 'h', 'c'].includes(key)) return;
      if (key === 'r' && current.session?.script && !current.session.running) doRun();
      else if (key === 'p' && current.session?.engineConnected) connection.control({ type: current.run.state === 'paused' ? 'resume' : 'pause' });
      else if (key === 't' && current.session?.engineConnected) connection.control({ type: 'takeover' });
      else if (key === 'h' && current.session?.engineConnected) connection.control({ type: 'handback' });
      else if (key === 'j' || event.key === 'ArrowDown') select(Math.min(steps.length - 1, (current.selected ?? -1) + 1));
      else if (key === 'k' || event.key === 'ArrowUp') select(Math.max(0, (current.selected ?? steps.length) - 1));
      else if (key === 'escape') select(null, false);
      else if (['1', '2', '3', '4'].includes(key)) setTab((['timeline', 'heal', 'output', 'cache'] as const)[Number(key) - 1]!);
      else if (key === 'c') store.update((next) => void (next.view = next.view === 'chaos' ? 'run' : 'chaos'));
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const pill = healing ? { tone: 'heal', text: 'Self-healing' } : { tone: run.state, text: STATE_LABEL[run.state] ?? run.state };
  const steps = run.steps.filter(Boolean);
  const done = steps.filter((step) => !['running', 'healing', 'gated'].includes(step.status)).length;

  return (
    <div class={`app state-${run.state}${healing ? ' is-healing' : ''}${report ? ' is-report' : ''}`}>
      <header class="topbar">
        <div class="brand" aria-label={BRAND.title}>
          <span class="brand-mark" aria-hidden="true" />
          <span class="brand-name">{BRAND.title}</span>
        </div>
        <div class="workflow" title={session?.script ?? ''}>
          {run.workflow ? <span class="workflow-name">{run.workflow}</span> : <span class="workflow-name is-empty">{session?.script ? session.script.split(/[\\/]/).pop() : 'no script'}</span>}
          {replay && <span class="tag tag-replay">{report ? 'report' : 'replay'} · {replay.id}</span>}
          {report && (
            <span class="report-note" title={report.frames.kept < report.frames.total ? `${report.frames.kept} of ${report.frames.total} recorded frames are in this file` : 'Every recorded frame is in this file'}>
              saved {report.generatedAt.slice(0, 16).replace('T', ' ')} UTC
            </span>
          )}
        </div>
        <nav class="views" aria-label="Views" hidden={report !== null}>
          <button class={`view${state.view === 'run' ? ' is-active' : ''}`} onClick={() => store.update((next) => void (next.view = 'run'))}>
            Run
          </button>
          <button class={`view${state.view === 'chaos' ? ' is-active' : ''}`} onClick={() => store.update((next) => void (next.view = 'chaos'))} title="Chaos suite (C)">
            Chaos
          </button>
          <TracesMenu state={state} />
        </nav>
        <div class="controls" hidden={report !== null}>
          {replay ? (
            <button class="btn" onClick={() => connection.closeTrace()}>
              Back to live
            </button>
          ) : session?.running ? (
            <button class="btn" onClick={() => connection.command({ type: 'stop' })} title="Stop the script">
              Stop
            </button>
          ) : null}
          <button class="btn btn-primary" onClick={doRun} disabled={!session?.script || session.running || !state.connected} title="Run the script (R)">
            <span class="glyph" aria-hidden="true">▶</span> Run
          </button>
          <button class="btn" onClick={togglePause} disabled={!active || human} title={run.state === 'paused' ? 'Resume (P)' : 'Pause at the next step (P)'}>
            {run.state === 'paused' ? 'Resume' : 'Pause'}
          </button>
          <button class="btn" onClick={() => connection.control({ type: 'takeover' })} disabled={!active || human} title="Take control at the next step boundary (T)">
            Take over
          </button>
          <button class={`btn${human ? ' btn-human' : ''}`} onClick={() => connection.control({ type: 'handback' })} disabled={!human || !live} title="Give control back to the engine (H)">
            Hand Back
          </button>
        </div>
        <div class="telemetry" aria-live="off">
          <span class={`status status-${pill.tone}`}>
            <span class="status-dot" />
            {pill.text}
          </span>
          <span class="metric" title="Elapsed time">
            <span class="metric-label">time</span>
            <span class="metric-value mono">{clock(elapsed(state))}</span>
          </span>
          <span class="metric" title="Steps that entered healing">
            <span class="metric-label">heals</span>
            <span class={`metric-value mono${run.cost.heals > 0 ? ' v-heal' : ''}`}>{run.cost.heals}</span>
          </span>
          <span class="metric" title={run.healing?.costReported === false ? 'This healer reports no token usage, so the cost is unknown' : 'Model cost of this run, from the token usage the API returned'}>
            <span class="metric-label">cost</span>
            <span class="metric-value mono">{run.healing?.costReported === false && run.cost.llmCalls > 0 ? 'n/r' : formatUsd(run.cost.usd)}</span>
          </span>
          {!state.connected && <span class="status status-failed">disconnected</span>}
        </div>
      </header>

      {state.notice && (
        <div class="notice notice-warn" role="alert">
          {state.notice}
          <button class="btn btn-icon btn-quiet" aria-label="Dismiss" onClick={() => store.update((next) => void (next.notice = null))}>
            ×
          </button>
        </div>
      )}

      {state.view === 'chaos' ? (
        <ChaosView state={state} connection={connection} />
      ) : (
        <div class="main">
          <aside class="steps" aria-label="Steps">
            <div class="pane-head">
              <span>Steps</span>
              <span class="pane-count mono">{steps.length > 0 ? `${done}/${steps.length}` : ''}</span>
            </div>
            {steps.length === 0 ? (
              <p class="hint">Each action in the script appears here as a named step.</p>
            ) : (
              <ol class="step-list">
                {steps.map((step) => (
                  <StepRow key={step.index} step={step} selected={state.selected === step.index} onSelect={() => select(step.index)} />
                ))}
              </ol>
            )}
            {run.healing && !run.healing.enabled && <div class="pane-foot">Healing is off: {run.healing.reason}</div>}
            {state.exit && state.exit.code !== 0 && live && <div class="pane-foot pane-foot-bad">The script exited with code {state.exit.code ?? state.exit.signal}.</div>}
          </aside>
          <Viewport state={state} connection={connection} />
          <Inspector state={state} connection={connection} onTab={setTab} />
        </div>
      )}

      {state.view === 'run' && run.finished && (
        <footer class={`summary summary-${run.finished.status}`} aria-live="polite">
          <span class="summary-line">{run.finished.summary}</span>
          <span class="summary-meta mono">
            {steps.length} steps · {run.cost.llmCalls} model {run.cost.llmCalls === 1 ? 'call' : 'calls'} · {run.healing?.costReported === false && run.cost.llmCalls > 0 ? 'tokens not reported' : `${run.cost.inputTokens + run.cost.outputTokens} tokens`} · total {formatDuration(run.finished.durationMs)}
          </span>
          {run.finished.error && <span class="summary-error">{run.finished.error}</span>}
        </footer>
      )}
    </div>
  );
}

render(<App />, document.getElementById('app')!);
connection.connect();
void connection.loadCaches();
const traceParam = params.get('trace');
if (traceParam) void connection.openTrace(traceParam);

// Small hook for automated UI checks: lets a test read the folded state.
(window as unknown as Record<string, unknown>).__debuggerState = () => store.state;
