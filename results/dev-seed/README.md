# Development seed (seed 1), healed by an agent

Measured on 2026-12-01 through the agent path: the chaos suite parked each heal request
and a Claude Sonnet subagent in Claude Code answered it with `selfheal agent wait` and
`selfheal agent answer`. The subagent saw only the heal requests and their screenshots;
it was told not to read any file of this repository.

The seed was run in two halves. Between them, three small changes were made in response
to the first healer's feedback: floating regions get a number in the element list, the
answer schema lost its integer-bound noise, and one sentence of the rules was reworded.

| Half | Scenarios | Met expectation | False heals | Model calls, cold | Model calls, warm after a pass |
|---|---|---|---|---|---|
| `scenarios-01-10` | 1–10 | 10 of 10 | 0 | 16 | 0 |
| `scenarios-11-20` | 11–20 | 10 of 10 | 0 | 14 | 0 |

Cost is not reported on the agent path. The recovery times in these files include the
agent's own turn time.
