# UI checks

These scripts drive the debugger UI with Playwright and save screenshots of each state
to `.chaos/shots/`. They use the word-matching **test adapter**, not a model, so the
numbers visible in the screenshots are not measurements.

| Script | States |
|---|---|
| `shots-run.ts` | idle, running, healing, healed, finished (Heal, Output, Cache, Timeline tabs), warm run |
| `shots-takeover-chaos.ts takeover` | awaiting human at a CAPTCHA, awaiting human at a high-risk step, aborted |
| `shots-takeover-chaos.ts chaos` | chaos scoreboard: empty, running, done |
| `demo-editor.ts` | the demo editor page: base, broken by the preset, edited by hand |
| `demo-flow.ts` | the real `demo` command, two takes with a reset between |

Run one with `node scripts/ui/<script>` after `npm run build`.
