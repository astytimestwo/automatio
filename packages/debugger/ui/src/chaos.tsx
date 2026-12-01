import { type ChaosRow, type ChaosRunResult, formatUsd } from '@selfheal/protocol';
import type { Connection } from './net.ts';
import type { AppState } from './store.ts';

const ms = (value: number | null): string => (value === null ? '–' : value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`);
const pct = (value: number): string => `${(value * 100).toFixed(value === 1 || value === 0 ? 0 : 1)}%`;

function expectedMet(row: ChaosRow, run: ChaosRunResult): boolean {
  if (row.expected === 'pass') return run.status === 'pass';
  if (row.expected === 'clean-fail') return run.status === 'clean-fail';
  return run.status === 'pass' || run.status === 'clean-fail';
}

function Cell({ row, run, active }: { row: ChaosRow; run: ChaosRunResult | null; active: boolean }) {
  if (!run) return <span class={active ? 'run-live' : 'run-wait'}>{active ? 'running…' : '·'}</span>;
  const ok = expectedMet(row, run);
  const tone = run.status === 'false-heal' ? 'bad' : ok ? 'ok' : 'warn';
  return (
    <span class={`run-result run-${tone}`} title={run.error ?? run.groundTruth.detail}>
      <span class="run-mark">{ok ? '✓' : '✗'}</span> {run.status}
    </span>
  );
}

/** The scoreboard. It updates live as the suite runs; every number comes from the runs. */
export function ChaosView({ state, connection }: { state: AppState; connection: Connection }) {
  const board = state.scoreboard;
  const session = state.session;
  // Unknown cost is shown as n/r (not reported), never as zero.
  const usd = (value: number): string => (board?.costReported === false ? 'n/r' : formatUsd(value));
  const running = session?.chaosRunning ?? false;
  return (
    <main class="chaos" aria-label="Chaos suite">
      <header class="chaos-head">
        <div>
          <h1>Chaos suite</h1>
          <p class="sub">20 scenarios against the mock portal. Each runs cold (empty cache), then warm (reusing the cache the cold run produced). Scored from the portal server's own record, never from the engine's report.</p>
        </div>
        <div class="chaos-actions">
          {board && (
            <span class="chaos-meta mono">
              {board.model} · {board.finishedAt ? `finished ${board.finishedAt.slice(11, 19)}` : 'in progress'}
            </span>
          )}
          {session?.chaosAvailable ? (
            running ? (
              <button class="btn" onClick={() => connection.command({ type: 'chaos.stop' })}>
                Stop after current
              </button>
            ) : (
              <button class="btn btn-primary" onClick={() => connection.command({ type: 'chaos.run' })} disabled={!session.healing.available} title={session.healing.available ? 'Run every scenario on every seed' : 'GEMINI_API_KEY is not set'}>
                Run suite
              </button>
            )
          ) : null}
        </div>
      </header>

      {!board && (
        <div class="chaos-empty">
          <p class="empty-title">No results yet</p>
          {session?.chaosAvailable ? (
            session.healing.available ? (
              <p>Press <b>Run suite</b>. Results appear here row by row.</p>
            ) : (
              <p>The suite needs a model: {session.healing.reason}. Nothing is shown here that was not measured.</p>
            )
          ) : (
            <p>
              Run <code>npm run chaos</code> to produce a scoreboard, or start the debugger with the chaos suite attached.
            </p>
          )}
        </div>
      )}

      {board && board.measured && board.costReported === false && (
        <div class="notice" role="note">
          Healed by an agent ({board.model}). An agent does not report token usage, so the cost columns are unknown, not zero, and recovery time includes the agent's own turn time.
        </div>
      )}

      {board && !board.measured && (
        <div class="notice notice-warn" role="alert">
          <b>Not a measurement.</b> This run used a test adapter ({board.provider}) instead of a model. It shows that the pipeline works; its success rate, latency and cost say nothing about real healing.
        </div>
      )}

      {board &&
        board.aggregates.map((total) => (
          <section key={total.seedGroup} class="tiles" aria-label={`Totals for ${total.seedGroup} seeds`}>
            <h2 class="tiles-title">
              {total.seedGroup === 'dev' ? 'Development seeds' : total.seedGroup === 'held-out' ? 'Held-out seeds' : 'All seeds'}
              <span class="h-note">{total.scenarios} scenario runs</span>
            </h2>
            <div class="tile-row">
              <div class="tile">
                <div class="tile-label">Healing success</div>
                <div class={`tile-value ${total.successes === total.scenarios ? 'v-ok' : ''}`}>{pct(total.successRate)}</div>
                <div class="tile-sub">
                  {total.successes} of {total.scenarios}
                </div>
              </div>
              <div class="tile">
                <div class="tile-label">False heals</div>
                <div class={`tile-value ${total.falseHeals === 0 ? 'v-ok' : 'v-bad'}`}>{total.falseHeals}</div>
                <div class="tile-sub">{pct(total.falseHealRate)} of runs · target 0</div>
              </div>
              <div class="tile">
                <div class="tile-label">Recovery p50 / p95</div>
                <div class="tile-value">
                  {ms(total.recoveryP50Ms)} <span class="tile-dim">/ {ms(total.recoveryP95Ms)}</span>
                </div>
                <div class="tile-sub">
                  detection {ms(total.detectP50Ms)} / {ms(total.detectP95Ms)}
                </div>
              </div>
              <div class="tile">
                <div class="tile-label">Cold run</div>
                <div class="tile-value">{usd(total.coldCostPerRunUsd)}</div>
                <div class="tile-sub">
                  per run · {total.coldLlmCalls} calls total{total.coldCostPerHealedRunUsd !== null ? ` · ${usd(total.coldCostPerHealedRunUsd)} per healed run` : ''}
                </div>
              </div>
              <div class="tile">
                <div class="tile-label">Warm run</div>
                <div class={`tile-value ${total.warmLlmCallsAfterPass === 0 ? 'v-ok' : 'v-warn'}`}>
                  {total.warmLlmCallsAfterPass} {total.warmLlmCallsAfterPass === 1 ? 'call' : 'calls'}
                </div>
                <div class="tile-sub" title="A scenario that fails cleanly has nothing to cache, so its warm run asks the model again.">
                  after a pass · expected 0 · {total.warmLlmCalls} incl. clean failures · {usd(total.warmCostUsd)}
                </div>
              </div>
            </div>
          </section>
        ))}

      {board && (
        <div class="grid-wrap chaos-table">
          <table class="grid">
            <thead>
              <tr>
                <th class="num">#</th>
                <th>Scenario</th>
                <th class="num">Seed</th>
                <th>Expected</th>
                <th>Cold</th>
                <th class="num">Healed steps</th>
                <th class="num">LLM calls</th>
                <th class="num">Tokens in / out</th>
                <th class="num">Cost</th>
                <th class="num">Recovery</th>
                <th class="num">Detection</th>
                <th>Warm</th>
                <th class="num">Warm calls</th>
                <th class="num">Warm cost</th>
              </tr>
            </thead>
            <tbody>
              {board.rows.map((row) => (
                <tr key={`${row.id}-${row.seed}`} class={row.state === 'cold' || row.state === 'warm' ? 'is-live' : ''} title={row.description}>
                  <td class="num mono">{row.id}</td>
                  <td>
                    {row.name}
                    {row.seedGroup === 'held-out' && <span class="tag">held-out</span>}
                  </td>
                  <td class="num mono">{row.seed}</td>
                  <td class="muted">{row.expected}</td>
                  <td>
                    <Cell row={row} run={row.cold} active={row.state === 'cold'} />
                  </td>
                  <td class="num mono">{row.cold?.healedSteps ?? ''}</td>
                  <td class="num mono">{row.cold?.llmCalls ?? ''}</td>
                  <td class="num mono">{row.cold ? (board.costReported === false ? 'n/r' : `${row.cold.inputTokens} / ${row.cold.outputTokens}`) : ''}</td>
                  <td class="num mono">{row.cold ? usd(row.cold.costUsd) : ''}</td>
                  <td class="num mono">{row.cold ? row.cold.recoveryMs.map(ms).join(', ') || '–' : ''}</td>
                  <td class="num mono">{row.cold ? row.cold.detectMs.map(ms).join(', ') || '–' : ''}</td>
                  <td>
                    <Cell row={row} run={row.warm} active={row.state === 'warm'} />
                  </td>
                  <td class={`num mono ${row.warm && row.warm.llmCalls > 0 ? 'v-warn' : ''}`}>{row.warm?.llmCalls ?? ''}</td>
                  <td class="num mono">{row.warm ? usd(row.warm.costUsd) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {board?.prices && (
        <p class="chaos-foot">
          Prices applied: ${board.prices.inputPerMTok} input and ${board.prices.outputPerMTok} output per 1M tokens for {board.model}, read from {board.prices.source} on {board.prices.asOf}. Machine: {board.machine}.
        </p>
      )}
    </main>
  );
}
