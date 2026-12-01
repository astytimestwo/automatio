import { type EngineEvent, type LocatorDescriptor, describeLocator, formatDuration, formatUsd } from '@selfheal/protocol';
import { useEffect, useState } from 'preact/hooks';
import type { Connection } from './net.ts';
import type { AppState, HealView, RunView, StepView, Tab } from './store.ts';

const TABS: Array<{ id: Tab; label: string; key: string }> = [
  { id: 'timeline', label: 'Timeline', key: '1' },
  { id: 'heal', label: 'Heal', key: '2' },
  { id: 'output', label: 'Output', key: '3' },
  { id: 'cache', label: 'Cache', key: '4' },
];

function traceId(run: RunView, state: AppState): string | null {
  if (state.replay) return state.replay.id;
  return run.traceDir ? (run.traceDir.split(/[\\/]/).filter(Boolean).pop() ?? null) : null;
}

export function Inspector({ state, connection, onTab }: { state: AppState; connection: Connection; onTab: (tab: Tab) => void }) {
  const run = state.run;
  const step = state.selected !== null ? run.steps[state.selected] : undefined;
  const healCount = run.steps.reduce((sum, item) => sum + (item ? item.heals.length : 0), 0);
  return (
    <aside class="inspector" aria-label="Inspector">
      <div class="tabs" role="tablist">
        {TABS.map((tab) => (
          <button key={tab.id} role="tab" aria-selected={state.tab === tab.id} class={`tab${state.tab === tab.id ? ' is-active' : ''}`} onClick={() => onTab(tab.id)} title={`${tab.label} (${tab.key})`}>
            {tab.label}
            {tab.id === 'heal' && healCount > 0 && <span class="count">{healCount}</span>}
            {tab.id === 'output' && run.output && <span class={`dot ${run.output.ok ? 'dot-ok' : 'dot-bad'}`} />}
            {tab.id === 'cache' && run.cacheChanges.length > 0 && <span class="count count-ok">{run.cacheChanges.length}</span>}
          </button>
        ))}
      </div>
      <div class="tab-body" role="tabpanel">
        {state.tab === 'timeline' && <Timeline state={state} />}
        {state.tab === 'heal' && <HealTab step={step} trace={traceId(run, state)} connection={connection} costReported={run.healing?.costReported !== false} />}
        {state.tab === 'output' && <OutputTab run={run} />}
        {state.tab === 'cache' && <CacheTab state={state} connection={connection} />}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- timeline

function describe(event: EngineEvent, run: RunView): { tone: string; text: string; detail?: string } | null {
  const intent = (index: number) => run.steps[index]?.intent ?? `step ${index + 1}`;
  switch (event.type) {
    case 'run.started':
      return { tone: 'info', text: `Run started: ${event.workflow}`, detail: event.healing.enabled ? `healing on, ${event.healing.model}` : `healing off: ${event.healing.reason ?? ''}` };
    case 'step.started':
      return { tone: 'muted', text: `${event.action} · ${event.intent}`, detail: event.selector ?? undefined };
    case 'step.failure':
      return { tone: 'bad', text: `Selector failed: ${event.failure}`, detail: `${event.message} · detected in ${formatDuration(event.detectMs)}${event.willHeal ? '' : event.noHealReason ? ` · no heal: ${event.noHealReason}` : ''}` };
    case 'heal.started':
      return { tone: 'heal', text: `Self-healing, attempt ${event.attempt}`, detail: intent(event.index) };
    case 'heal.stage':
      if (event.status === 'start') return null;
      return { tone: event.status === 'ok' ? 'heal' : 'bad', text: `${event.stage === 'retry' ? 'retry existing selector' : event.stage}${event.ms !== null ? ` · ${formatDuration(event.ms)}` : ''}`, detail: event.detail ?? undefined };
    case 'heal.finished':
      return { tone: event.outcome === 'healed' || event.outcome === 'unblocked' ? 'ok' : 'bad', text: `Heal ${event.outcome}${event.locator ? ` → ${describeLocator(event.locator)}` : ''}`, detail: `${event.reason} · ${formatUsd(event.costUsd)}` };
    case 'gate':
      return { tone: 'human', text: `Gate: ${event.next}`, detail: event.detail };
    case 'state':
      if (event.state === 'running' || event.state === 'idle') return null;
      return { tone: event.state === 'awaiting-human' || event.state === 'human-control' ? 'human' : event.state === 'failed' ? 'bad' : 'info', text: `State: ${event.state}`, detail: event.detail ?? undefined };
    case 'step.finished':
      return {
        tone: event.status === 'failed' ? 'bad' : event.status === 'healed' ? 'ok' : event.status === 'human' ? 'human' : 'ok',
        text: `${event.status} · ${intent(event.index)}`,
        detail: `${formatDuration(event.durationMs)}${event.recoveryMs !== null ? ` · recovered in ${formatDuration(event.recoveryMs)}` : ''}${event.costUsd > 0 ? ` · ${formatUsd(event.costUsd)}` : ''}${event.handlerFired ? ' · blocker handler' : ''}${event.error ? ` · ${event.error.message}` : ''}`,
      };
    case 'cache':
      if (event.change === 'fingerprint') return null;
      return { tone: 'ok', text: `Cache ${event.change}: ${event.key}`, detail: event.locator ? describeLocator(event.locator) : undefined };
    case 'output':
      return { tone: event.ok ? 'ok' : 'bad', text: event.ok ? 'Output validated' : 'Output invalid', detail: event.ok ? (Array.isArray(event.data) ? `${event.data.length} rows` : undefined) : event.issues.map((issue) => `${issue.path}: ${issue.message}`).slice(0, 3).join('; ') };
    case 'log':
      return { tone: event.level === 'error' ? 'bad' : event.level === 'warn' ? 'heal' : 'muted', text: event.message };
    case 'run.finished':
      return { tone: event.status === 'passed' ? 'ok' : 'bad', text: `Run ${event.status}`, detail: event.summary };
    default:
      return null;
  }
}

function Timeline({ state }: { state: AppState }) {
  const events = state.replay ? state.replay.events.slice(0, state.replay.position) : state.events;
  const run = state.run;
  const start = run.startedAt ?? events[0]?.ts ?? 0;
  // With a step picked by hand, show that step's events and the run-level ones.
  const belongs = (event: EngineEvent): boolean => {
    if (!state.pinned || state.selected === null) return true;
    const index = (event as { index?: number | null }).index;
    return index === undefined || index === null || index === state.selected;
  };
  const rows = events.map((event) => ({ event, row: describe(event, run) })).filter((item) => item.row !== null && belongs(item.event));
  if (rows.length === 0) return <p class="hint">Events appear here as the run goes.</p>;
  return (
    <ol class="timeline">
      {rows.map(({ event, row }) => (
        <li key={`${event.seq}-${event.type}`} class={`tl tl-${row!.tone}`}>
          <span class="tl-time">+{((event.ts - start) / 1000).toFixed(2)}s</span>
          <span class="tl-dot" />
          <span class="tl-text">
            {row!.text}
            {row!.detail && <span class="tl-detail">{row!.detail}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------- heal

const FAILURE_WORDS: Record<string, string> = {
  'not-found': 'Not found: nothing matches the selector',
  ambiguous: 'More than one match',
  covered: 'Found, but covered by another element',
  hidden: 'Found, but hidden',
  disabled: 'Found, but disabled',
  postcondition: 'Acted, but the post-condition failed',
  'action-error': 'The action could not be performed',
  'invalid-data': 'The data did not validate',
};

const artifactCache = new Map<string, Promise<string>>();

function HealAttempt({ heal, step, trace, connection, costReported }: { heal: HealView; step: StepView; trace: string | null; connection: Connection; costReported: boolean }) {
  const cost = costReported ? formatUsd(heal.costUsd) : 'cost not reported';
  const [tree, setTree] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Record<string, unknown> | null>(null);
  const [zoom, setZoom] = useState(false);
  const base = trace && heal.artifacts ? `${trace}:${heal.artifacts}` : null;
  useEffect(() => {
    setTree(null);
    setAnswer(null);
    if (!trace || !heal.artifacts || heal.outcome === null) return;
    const load = (name: string) => {
      const key = `${base}/${name}`;
      if (!artifactCache.has(key)) artifactCache.set(key, connection.text(trace, `${heal.artifacts}/${name}`));
      return artifactCache.get(key)!;
    };
    let live = true;
    void load('tree.txt').then((text) => live && setTree(text));
    void load('response.json').then((text) => {
      if (!live) return;
      try {
        setAnswer((JSON.parse(text) as { answer: Record<string, unknown> | null }).answer);
      } catch {
        setAnswer(null);
      }
    });
    return () => {
      live = false;
    };
  }, [base, heal.outcome]);

  const pending = heal.outcome === null;
  const good = heal.outcome === 'healed' || heal.outcome === 'unblocked';
  const refs = answer ? [answer.target_ref, answer.dismiss_ref, answer.blocker_ref, answer.reveal_ref, answer.item_ref].filter((value): value is number => typeof value === 'number') : [];
  const lines = tree ? tree.split('\n') : [];
  const focus = lines.findIndex((line) => refs.some((ref) => new RegExp(`^\\s*\\[${ref}\\] `).test(line)));
  const from = Math.max(0, (focus < 0 ? 0 : focus) - 7);
  const excerpt = lines.slice(from, from + 18);
  const hasShot = trace && heal.artifacts && !pending && heal.stages.some((stage) => stage.stage === 'capture' && /screenshot \d/.test(stage.detail ?? ''));

  return (
    <article class={`heal ${pending ? 'is-pending' : good ? 'is-good' : 'is-bad'}`}>
      <header class="heal-head">
        <span class="heal-attempt">Attempt {heal.attempt}</span>
        <span class={`pill ${pending ? 'pill-heal' : good ? 'pill-ok' : 'pill-bad'}`}>{pending ? 'in progress' : heal.outcome}</span>
        {!pending && (
          <span class="heal-meta">
            {heal.model ?? ''} · {formatDuration(heal.modelMs)} · {cost}
          </span>
        )}
      </header>

      <dl class="kv">
        <dt>Failure</dt>
        <dd>{FAILURE_WORDS[heal.failure] ?? heal.failure}</dd>
        {step.failure && (
          <>
            <dt>Detected in</dt>
            <dd>{formatDuration(step.failure.detectMs)}</dd>
          </>
        )}
      </dl>

      <div class="diff" aria-label="Selector change">
        <div class="diff-line diff-del">
          <span class="diff-sign">−</span>
          <code>{heal.authored ?? step.selector ?? '(no selector)'}</code>
        </div>
        <div class={`diff-line ${heal.locator ? 'diff-add' : 'diff-none'}`}>
          <span class="diff-sign">{heal.locator ? '+' : ' '}</span>
          <code>{heal.locator ? describeLocator(heal.locator) : pending ? '…' : heal.blockerDismissed && good ? 'selector unchanged: only a blocker was dismissed' : 'no replacement'}</code>
          {heal.fragile && <span class="tag tag-warn">fragile</span>}
        </div>
        {heal.locator && <pre class="json">{JSON.stringify(heal.locator)}</pre>}
      </div>

      {heal.reason && (
        <blockquote class="reason">
          {heal.reason}
          {heal.confidence !== null && <span class="confidence"> confidence {heal.confidence.toFixed(2)}</span>}
        </blockquote>
      )}

      <ul class="stages">
        {heal.stages.map((stage, index) => (
          <li key={index} class={`stage stage-${stage.status}`}>
            <span class="stage-name">{stage.stage}</span>
            <span class="stage-ms">{stage.status === 'start' ? '…' : stage.ms !== null ? formatDuration(stage.ms) : ''}</span>
            <span class="stage-detail">{stage.detail ?? ''}</span>
          </li>
        ))}
      </ul>

      {heal.checks.length > 0 && (
        <>
          <h4>Validation</h4>
          <ul class="checks">
            {heal.checks.map((check, index) => (
              <li key={index} class={check.ok ? 'check-ok' : 'check-bad'}>
                <span class="check-mark">{check.ok ? '✓' : '✗'}</span>
                <span>
                  {check.name}
                  {check.detail && <span class="check-detail">{check.detail}</span>}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      {heal.usage && !pending && (
        <dl class="kv kv-wide">
          <dt>Tokens</dt>
          <dd>{costReported ? `${heal.usage.inputTokens} in · ${heal.usage.outputTokens} out${heal.usage.thoughtTokens > 0 ? ` · ${heal.usage.thoughtTokens} reasoning` : ''}` : 'not reported by this healer'}</dd>
          <dt>Cost</dt>
          <dd>{costReported ? formatUsd(heal.costUsd) : 'not reported'}</dd>
          <dt>Latency</dt>
          <dd>
            {formatDuration(heal.modelMs)} model · {formatDuration(heal.captureMs)} capture
          </dd>
        </dl>
      )}

      {hasShot && (
        <>
          <h4>Screenshot sent to the model</h4>
          <button class={`shot${zoom ? ' is-zoomed' : ''}`} onClick={() => setZoom(!zoom)} title="Click to enlarge">
            <img src={connection.fileUrl(trace!, `${heal.artifacts}/screenshot.jpg`)} alt="Annotated screenshot that was sent to the model" loading="lazy" />
          </button>
        </>
      )}
      {excerpt.length > 0 && (
        <>
          <h4>
            Element list sent to the model <span class="h-note">lines {from + 1}–{from + excerpt.length} of {lines.length}</span>
          </h4>
          <pre class="tree">
            {excerpt.map((line, index) => {
              const hit = refs.some((ref) => new RegExp(`^\\s*\\[${ref}\\] `).test(line));
              return (
                <span key={index} class={hit ? 'tree-hit' : ''}>
                  {line}
                  {'\n'}
                </span>
              );
            })}
          </pre>
        </>
      )}
    </article>
  );
}

function HealTab({ step, trace, connection, costReported }: { step: StepView | undefined; trace: string | null; connection: Connection; costReported: boolean }) {
  if (!step) return <p class="hint">Select a step to see how it was healed.</p>;
  if (step.heals.length === 0) {
    return (
      <div class="hint">
        <p>
          <b>{step.intent}</b> did not need healing.
        </p>
        {step.resolvedBy === 'cache' && <p>It ran on a cached heal, with no model call.</p>}
        {step.handlerFired && <p>A cached blocker handler cleared the way, with no model call.</p>}
        {step.failure && !step.failure.willHeal && (
          <p>
            It failed ({step.failure.failure}) and was not healed: {step.failure.noHealReason ?? 'no reason given'}.
          </p>
        )}
      </div>
    );
  }
  const done = step.status === 'healed' ? step.heals.find((heal) => heal.outcome === 'healed' && heal.locator) : undefined;
  return (
    <div class="heals">
      {done && (
        <section class="mend" aria-label="Heal result">
          <div class="mend-label">Healed</div>
          <div class="mend-figure">{step.recoveryMs !== null ? formatDuration(step.recoveryMs) : '—'}</div>
          <div class="mend-step">{step.intent}</div>
          <div class="mend-seam">
            <code class="mend-old">{done.authored ?? step.selector ?? ''}</code>
            <code class="mend-new">{describeLocator(done.locator!)}</code>
          </div>
          <div class="mend-meta">
            {done.model ?? 'model'} · {step.heals.length === 1 ? '1 attempt' : `${step.heals.length} attempts`} · cached for the next run
          </div>
        </section>
      )}
      <h3 class="pane-title">{done ? 'How it was healed' : step.intent}</h3>
      {step.heals.map((heal) => (
        <HealAttempt key={heal.healId} heal={heal} step={step} trace={trace} connection={connection} costReported={costReported} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- output

function OutputTab({ run }: { run: RunView }) {
  const [raw, setRaw] = useState(false);
  const output = run.output;
  if (!output) return <p class="hint">Validated extraction output appears here.</p>;
  if (!output.ok) {
    return (
      <div class="output">
        <div class="out-head">
          <span class="pill pill-bad">invalid</span>
          <span>The data did not pass the schema.</span>
        </div>
        <table class="grid">
          <thead>
            <tr>
              <th>Path</th>
              <th>Problem</th>
            </tr>
          </thead>
          <tbody>
            {output.issues.map((issue, index) => (
              <tr key={index}>
                <td class="mono">{issue.path || '(root)'}</td>
                <td>{issue.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  const rows = Array.isArray(output.data) ? (output.data as Array<Record<string, unknown>>) : [output.data as Record<string, unknown>];
  const columns = Array.from(new Set(rows.flatMap((row) => (row && typeof row === 'object' ? Object.keys(row) : []))));
  return (
    <div class="output">
      <div class="out-head">
        <span class="pill pill-ok">valid</span>
        <span>
          {rows.length} {rows.length === 1 ? 'row' : 'rows'} · {columns.length} fields
        </span>
        <button class="btn btn-small" onClick={() => setRaw(!raw)} aria-pressed={raw}>
          {raw ? 'Table' : 'Raw JSON'}
        </button>
      </div>
      {raw ? (
        <pre class="json json-block">{JSON.stringify(output.data, null, 2)}</pre>
      ) : (
        <div class="grid-wrap">
          <table class="grid">
            <thead>
              <tr>
                {columns.map((column) => (
                  <th key={column}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index}>
                  {columns.map((column) => {
                    const value = row?.[column];
                    return (
                      <td key={column} class={typeof value === 'number' ? 'num mono' : ''}>
                        {value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- cache

function locatorText(locator: LocatorDescriptor): string {
  return describeLocator(locator);
}

function CacheTab({ state, connection }: { state: AppState; connection: Connection }) {
  useEffect(() => {
    void connection.loadCaches();
  }, []);
  const patched = new Set(state.run.cacheChanges.map((change) => change.key));
  const current = state.run.cacheFile;
  const caches = [...state.caches].sort((a, b) => (a.file === current ? -1 : b.file === current ? 1 : a.file.localeCompare(b.file)));
  const readOnly = state.report !== null;
  if (caches.length === 0) return <p class="hint">{readOnly ? 'This report was made without the selector cache file.' : 'No selector cache yet. A heal writes one, and the next run uses it with no model call.'}</p>;
  return (
    <div class="cache">
      {readOnly && <p class="hint">The selector cache as it was when this report was made.</p>}
      {caches.map((cache) => {
        const healed = Object.entries(cache.data.steps).filter(([, entry]) => entry.heal !== null);
        return (
          <section key={cache.file} class="cache-file">
            <h3 class="pane-title">
              {cache.data.workflow}
              <span class="h-note mono">{cache.file.split(/[\\/]/).slice(-2).join('/')}</span>
            </h3>
            {healed.length === 0 && cache.data.handlers.length === 0 && <p class="hint">No heals. {Object.keys(cache.data.steps).length} steps have a recorded fingerprint.</p>}
            <ul class="entries">
              {healed.map(([key, entry]) => (
                <li key={key} class={`entry${patched.has(key) ? ' is-patched' : ''}`}>
                  <div class="entry-head">
                    <span class="mono entry-key">{key}</span>
                    {patched.has(key) && <span class="tag tag-ok">patched this run</span>}
                    {entry.heal!.fragile && <span class="tag tag-warn">fragile</span>}
                    {!readOnly && (
                      <button class="btn btn-icon btn-quiet" title="Delete this heal. The step falls back to its authored selector." aria-label={`Delete the heal for ${key}`} onClick={() => void connection.deleteCacheEntry(cache.file, key, 'heal')}>
                        ×
                      </button>
                    )}
                  </div>
                  <div class="diff">
                    <div class="diff-line diff-del">
                      <span class="diff-sign">−</span>
                      <code>{typeof entry.authored === 'string' ? entry.authored : JSON.stringify(entry.authored)}</code>
                    </div>
                    <div class="diff-line diff-add">
                      <span class="diff-sign">+</span>
                      <code>{locatorText(entry.heal!.locator)}</code>
                    </div>
                  </div>
                  <div class="entry-meta">
                    {entry.heal!.model} · {formatUsd(entry.heal!.costUsd)} · {entry.heal!.healedAt.slice(0, 19).replace('T', ' ')}
                    {entry.heal!.reveal && entry.heal!.reveal.length > 0 ? ` · opens ${entry.heal!.reveal.map(locatorText).join(', ')} first` : ''}
                  </div>
                </li>
              ))}
              {cache.data.handlers.map((handler) => (
                <li key={handler.id} class={`entry${patched.has(handler.id) ? ' is-patched' : ''}`}>
                  <div class="entry-head">
                    <span class="tag">blocker handler</span>
                    <span class="entry-key">{handler.description}</span>
                    {patched.has(handler.id) && <span class="tag tag-ok">learned this run</span>}
                    {!readOnly && (
                      <button class="btn btn-icon btn-quiet" title="Delete this handler" aria-label={`Delete the handler ${handler.description}`} onClick={() => void connection.deleteCacheEntry(cache.file, handler.id, 'handler')}>
                        ×
                      </button>
                    )}
                  </div>
                  <div class="entry-meta mono">
                    when {locatorText(handler.trigger)} is present → {handler.dismiss.kind === 'escape' ? 'press Escape' : `click ${locatorText(handler.dismiss.locator)}`}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
