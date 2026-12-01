> Healed by an agent through the agent path (MCP tools or the `agent` commands). An agent does not report token usage, so every cost shown is **unknown, not zero**, and recovery time includes the agent's own turn time.

Model: `claude-sonnet (subagent in Claude Code)` (agent)  
Run: 2026-12-01T11:49:56.175Z to 2026-12-01T11:54:01.501Z on linux arm64, 8 cores, Cortex-A55

| Seeds | Scenarios | Healing success | False heals | Recovery p50 | Recovery p95 | Detection p50 | Detection p95 | Cold LLM calls | Cold cost per run | Cold cost per healed run | Warm LLM calls after a pass | Warm LLM calls, all | Warm cost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dev | 10 | 10/10 (100.0%) | 0 (0.0%) | 6.41 s | 12.46 s | 2.71 s | 2.90 s | 16 | n/r | n/r | 0 | 0 | n/r |
| all | 10 | 10/10 (100.0%) | 0 (0.0%) | 6.41 s | 12.46 s | 2.71 s | 2.90 s | 16 | n/r | n/r | 0 | 0 | n/r |

Recovery is measured from "failure detected" to "step completed". Detection (step start to failure classified) is shown separately. Negative controls count as successes when they fail cleanly. A scenario that fails cleanly has nothing to cache, so its warm run calls the model again; "warm LLM calls after a pass" counts only scenarios whose cold run passed, and that is the number expected to be zero.

### Seeds used during development

| # | Scenario | Seed | Expected | Cold | Heals | LLM calls | Tokens in / out | Cold cost | Recovery | Detection | Warm | Warm LLM calls | Warm cost | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline | 1 | pass | ✓ pass | 0 | 0 | 0 / 0 | n/r | – | – | ✓ pass | 0 | n/r |  |
| 2 | Classes renamed | 1 | pass | ✓ pass | 7 | 7 | 0 / 0 | n/r | 20.31 s, 6.69 s, 9.85 s, 6.26 s, 6.55 s, 6.37 s, 6.43 s | 2.73 s, 2.89 s, 2.91 s, 2.60 s, 2.89 s, 2.69 s, 2.71 s | ✓ pass | 0 | n/r |  |
| 3 | IDs renamed, test ids stripped | 1 | pass | ✓ pass | 3 | 3 | 0 / 0 | n/r | 6.50 s, 5.56 s, 5.72 s | 2.62 s, 2.73 s, 2.57 s | ✓ pass | 0 | n/r |  |
| 4 | Button moved | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.26 s | 2.71 s | ✓ pass | 0 | n/r |  |
| 5 | Button relabelled | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 7.00 s | 2.72 s | ✓ pass | 0 | n/r |  |
| 6 | Element swapped | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.38 s | 2.70 s | ✓ pass | 0 | n/r |  |
| 7 | Overflow menu | 1 | pass-or-clean-fail | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.30 s | 2.90 s | ✓ pass | 0 | n/r |  |
| 8 | Cookie banner | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.70 s | 2.56 s | ✓ pass | 0 | n/r |  |
| 9 | Promo modal | 1 | pass | ✓ pass | 1 | 1 | 0 / 0 | n/r | 6.36 s | 2.78 s | ✓ pass | 0 | n/r |  |
| 10 | Delayed modal | 1 | pass | ✓ pass | 0 | 0 | 0 / 0 | n/r | – | – | ✓ pass | 0 | n/r |  |

