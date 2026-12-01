> Healed by an agent through the agent path (MCP tools or the `agent` commands). An agent does not report token usage, so every cost shown is **unknown, not zero**, and recovery time includes the agent's own turn time.

Model: `claude-sonnet (subagent in Claude Code)` (agent)  
Run: 2026-12-01T11:54:59.976Z to 2026-12-01T11:58:57.471Z on linux arm64, 8 cores, Cortex-A55

| Seeds | Scenarios | Healing success | False heals | Recovery p50 | Recovery p95 | Detection p50 | Detection p95 | Cold LLM calls | Cold cost per run | Cold cost per healed run | Warm LLM calls after a pass | Warm LLM calls, all | Warm cost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dev | 10 | 10/10 (100.0%) | 0 (0.0%) | 6.32 s | 8.49 s | 2.73 s | 2.93 s | 14 | n/r | n/r | 0 | 1 | n/r |
| all | 10 | 10/10 (100.0%) | 0 (0.0%) | 6.32 s | 8.49 s | 2.73 s | 2.93 s | 14 | n/r | n/r | 0 | 1 | n/r |

Recovery is measured from "failure detected" to "step completed". Detection (step start to failure classified) is shown separately. Negative controls count as successes when they fail cleanly. A scenario that fails cleanly has nothing to cache, so its warm run calls the model again; "warm LLM calls after a pass" counts only scenarios whose cold run passed, and that is the number expected to be zero.

### Seeds used during development

| # | Scenario | Seed | Expected | Cold | Heals | LLM calls | Tokens in / out | Cold cost | Recovery | Detection | Warm | Warm LLM calls | Warm cost | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 11 | Chat widget | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.96 s | 2.79 s | ✓ pass | 0 | n/r |  |
| 12 | Table as cards | 1 | pass | ✓ pass | 2 | 2 | 0 / 0 | n/r | 6.99 s, 6.43 s | 2.92 s, 2.73 s | ✓ pass | 0 | n/r |  |
| 13 | Columns reordered | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 10.14 s | 2.77 s | ✓ pass | 0 | n/r |  |
| 14 | Field names changed | 1 | pass | ✓ pass | 3 | 3 | 0 / 0 | n/r | 5.87 s, 5.96 s, 5.74 s | 2.64 s, 2.68 s, 2.58 s | ✓ pass | 0 | n/r |  |
| 15 | Labels to placeholders | 1 | pass | ✓ pass | 2 | 2 | 0 / 0 | n/r | 6.07 s, 5.74 s | 2.64 s, 2.67 s | ✓ pass | 0 | n/r |  |
| 16 | Decoy: similar button | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 7.39 s | 2.95 s | ✓ pass | 0 | n/r |  |
| 17 | Decoy: duplicate | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.36 s | 480 ms | ✓ pass | 0 | n/r |  |
| 18 | Slow load | 1 | pass | ✓ pass | 0 | 0 | 0 / 0 | n/r | – | – | ✓ pass | 0 | n/r |  |
| 19 | Three combined (demo) | 1 | pass | ✓ pass | 2 | 2 | 0 / 0 | n/r | 6.32 s, 6.24 s | 2.88 s, 2.83 s | ✓ pass | 0 | n/r |  |
| 20 | Target removed | 1 | clean-fail | ✓ clean-fail | 0 | 1 | 0 / 0 | n/r | – | – | ✓ clean-fail | 1 | n/r |  |

