> Healed by an agent through the agent path (MCP tools or the `agent` commands). An agent does not report token usage, so every cost shown is **unknown, not zero**, and recovery time includes the agent's own turn time.

Model: `claude-sonnet (subagent in Claude Code)` (agent)  
Run: 2026-12-01T12:01:32.928Z to 2026-12-01T12:18:16.281Z on linux arm64, 8 cores, Cortex-A55

| Seeds | Scenarios | Healing success | False heals | Recovery p50 | Recovery p95 | Detection p50 | Detection p95 | Cold LLM calls | Cold cost per run | Cold cost per healed run | Warm LLM calls after a pass | Warm LLM calls, all | Warm cost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| held-out | 40 | 40/40 (100.0%) | 0 (0.0%) | 6.60 s | 11.63 s | 2.71 s | 2.93 s | 60 | n/r | n/r | 0 | 2 | n/r |
| all | 40 | 40/40 (100.0%) | 0 (0.0%) | 6.60 s | 11.63 s | 2.71 s | 2.93 s | 60 | n/r | n/r | 0 | 2 | n/r |

Recovery is measured from "failure detected" to "step completed". Detection (step start to failure classified) is shown separately. Negative controls count as successes when they fail cleanly. A scenario that fails cleanly has nothing to cache, so its warm run calls the model again; "warm LLM calls after a pass" counts only scenarios whose cold run passed, and that is the number expected to be zero.

### Held-out seeds

| # | Scenario | Seed | Expected | Cold | Heals | LLM calls | Tokens in / out | Cold cost | Recovery | Detection | Warm | Warm LLM calls | Warm cost | Notes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Baseline | 31337 | pass | ✓ pass | 0 | 0 | n/r | n/r | – | – | ✓ pass | 0 | n/r |  |
| 2 | Classes renamed | 31337 | pass | ✓ pass | 7 | 7 | n/r | n/r | 6.86 s, 6.09 s, 6.99 s, 6.38 s, 6.54 s, 6.14 s, 6.11 s | 2.52 s, 2.71 s, 2.92 s, 2.55 s, 2.90 s, 2.88 s, 2.52 s | ✓ pass | 0 | n/r |  |
| 3 | IDs renamed, test ids stripped | 31337 | pass | ✓ pass | 3 | 3 | n/r | n/r | 5.60 s, 5.72 s, 5.81 s | 2.63 s, 2.69 s, 2.67 s | ✓ pass | 0 | n/r |  |
| 4 | Button moved | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.20 s | 2.71 s | ✓ pass | 0 | n/r |  |
| 5 | Button relabelled | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.26 s | 2.70 s | ✓ pass | 0 | n/r |  |
| 6 | Element swapped | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.67 s | 2.93 s | ✓ pass | 0 | n/r |  |
| 7 | Overflow menu | 31337 | pass-or-clean-fail | ✓ pass | 1 | 1 | n/r | n/r | 6.83 s | 2.91 s | ✓ pass | 0 | n/r |  |
| 8 | Cookie banner | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.46 s | 2.56 s | ✓ pass | 0 | n/r |  |
| 9 | Promo modal | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.91 s | 2.95 s | ✓ pass | 0 | n/r |  |
| 10 | Delayed modal | 31337 | pass | ✓ pass | 0 | 0 | n/r | n/r | – | – | ✓ pass | 0 | n/r |  |
| 11 | Chat widget | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 27.04 s | 2.78 s | ✓ pass | 0 | n/r |  |
| 12 | Table as cards | 31337 | pass | ✓ pass | 2 | 2 | n/r | n/r | 6.75 s, 5.97 s | 2.85 s, 2.73 s | ✓ pass | 0 | n/r |  |
| 13 | Columns reordered | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 8.03 s | 2.71 s | ✓ pass | 0 | n/r |  |
| 14 | Field names changed | 31337 | pass | ✓ pass | 3 | 3 | n/r | n/r | 5.56 s, 5.57 s, 7.03 s | 2.61 s, 2.66 s, 2.51 s | ✓ pass | 0 | n/r |  |
| 15 | Labels to placeholders | 31337 | pass | ✓ pass | 2 | 2 | n/r | n/r | 6.33 s, 7.11 s | 2.59 s, 2.71 s | ✓ pass | 0 | n/r |  |
| 16 | Decoy: similar button | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.30 s | 2.77 s | ✓ pass | 0 | n/r |  |
| 17 | Decoy: duplicate | 31337 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.47 s | 488 ms | ✓ pass | 0 | n/r |  |
| 18 | Slow load | 31337 | pass | ✓ pass | 0 | 0 | n/r | n/r | – | – | ✓ pass | 0 | n/r |  |
| 19 | Three combined (demo) | 31337 | pass | ✓ pass | 2 | 2 | n/r | n/r | 6.88 s, 5.90 s | 2.74 s, 2.89 s | ✓ pass | 0 | n/r |  |
| 20 | Target removed | 31337 | clean-fail | ✓ clean-fail | 0 | 1 | n/r | n/r | – | – | ✓ clean-fail | 1 | n/r |  |
| 1 | Baseline | 271828 | pass | ✓ pass | 0 | 0 | n/r | n/r | – | – | ✓ pass | 0 | n/r |  |
| 2 | Classes renamed | 271828 | pass | ✓ pass | 7 | 7 | n/r | n/r | 6.23 s, 23.80 s, 6.81 s, 5.99 s, 5.91 s, 7.45 s, 7.18 s | 2.53 s, 2.99 s, 2.85 s, 2.51 s, 2.69 s, 2.89 s, 2.55 s | ✓ pass | 0 | n/r |  |
| 3 | IDs renamed, test ids stripped | 271828 | pass | ✓ pass | 3 | 3 | n/r | n/r | 7.59 s, 7.11 s, 6.72 s | 2.83 s, 2.69 s, 2.60 s | ✓ pass | 0 | n/r |  |
| 4 | Button moved | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.45 s | 2.92 s | ✓ pass | 0 | n/r |  |
| 5 | Button relabelled | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.24 s | 2.77 s | ✓ pass | 0 | n/r |  |
| 6 | Element swapped | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.45 s | 2.73 s | ✓ pass | 0 | n/r |  |
| 7 | Overflow menu | 271828 | pass-or-clean-fail | ✓ pass | 1 | 1 | n/r | n/r | 7.50 s | 2.95 s | ✓ pass | 0 | n/r |  |
| 8 | Cookie banner | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.11 s | 2.55 s | ✓ pass | 0 | n/r |  |
| 9 | Promo modal | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.81 s | 2.78 s | ✓ pass | 0 | n/r |  |
| 10 | Delayed modal | 271828 | pass | ✓ pass | 0 | 0 | n/r | n/r | – | – | ✓ pass | 0 | n/r |  |
| 11 | Chat widget | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.24 s | 2.73 s | ✓ pass | 0 | n/r |  |
| 12 | Table as cards | 271828 | pass | ✓ pass | 2 | 2 | n/r | n/r | 49.94 s, 5.95 s | 2.91 s, 2.69 s | ✓ pass | 0 | n/r |  |
| 13 | Columns reordered | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 7.42 s | 2.75 s | ✓ pass | 0 | n/r |  |
| 14 | Field names changed | 271828 | pass | ✓ pass | 3 | 3 | n/r | n/r | 5.72 s, 5.81 s, 5.90 s | 2.80 s, 2.64 s, 2.51 s | ✓ pass | 0 | n/r |  |
| 15 | Labels to placeholders | 271828 | pass | ✓ pass | 2 | 2 | n/r | n/r | 6.24 s, 5.17 s | 2.60 s, 2.69 s | ✓ pass | 0 | n/r |  |
| 16 | Decoy: similar button | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 9.48 s | 2.92 s | ✓ pass | 0 | n/r |  |
| 17 | Decoy: duplicate | 271828 | pass | ✓ pass | 1 | 1 | n/r | n/r | 6.49 s | 423 ms | ✓ pass | 0 | n/r |  |
| 18 | Slow load | 271828 | pass | ✓ pass | 0 | 0 | n/r | n/r | – | – | ✓ pass | 0 | n/r |  |
| 19 | Three combined (demo) | 271828 | pass | ✓ pass | 2 | 2 | n/r | n/r | 6.45 s, 5.78 s | 2.91 s, 2.85 s | ✓ pass | 0 | n/r |  |
| 20 | Target removed | 271828 | clean-fail | ✓ clean-fail | 0 | 1 | n/r | n/r | – | – | ✓ clean-fail | 1 | n/r |  |

