# automatio: self-healing Playwright scripts

Your Playwright script runs on ordinary selectors, at ordinary speed, with no model involved. When a step fails because the site changed, a model is asked one question: *which element on this page does this step mean?* The answer is checked, the step continues, and the repaired selector is saved. The next run uses the saved one and makes no model call at all.

There are two ways to supply the model:

- **Your AI agent, through MCP.** Claude Code or another MCP client runs the script and answers the repair requests itself. No API key. This is the path that has been measured.
- **A model API,** for unattended runs such as CI. The code is there (Google Gemini by default, or any OpenAI-compatible endpoint), but it has not made a real call yet.

It comes with a live debugger, a report you can open in a browser, and a test suite of 20 scenarios on a demo site that changes under the script.

**Status:** version 0.1, Chromium only, not on npm. In the code the package is called `selfheal`, a working name. The npm package of that name is someone else's: don't install it. Run this from a clone, as shown below.

> **Status of the numbers.** The [scoreboard](#scoreboard) below is a real measurement:
> 40 scenario runs on two held-out seeds, healed by a real model through the agent path
> (a Claude Sonnet subagent in Claude Code that saw only the heal requests). Result:
> 40 of 40 met their expected outcome, 0 false heals, 0 model calls on warm runs after a
> pass. What is **not** measured yet: the direct model-API path. The machine this was
> built on had no API key, so there is no dollar cost per heal and no API latency here,
> and the Gemini adapter has never made a real call.

## Contents

- [Quickstart](#quickstart)
- [The API](#the-api)
- [How healing works](#how-healing-works)
- [Configuration](#configuration)
- [What is sent to the model](#what-is-sent-to-the-model)
- [Security notes](#security-notes)
- [The debugger](#the-debugger)
- [Human takeover](#human-takeover)
- [Healing through your agent (MCP)](#healing-through-your-agent-mcp)
- [Other models and hooks](#other-models-and-hooks)
- [The chaos suite](#the-chaos-suite)
- [Scoreboard](#scoreboard)
- [The demo](#the-demo)
- [Repository layout and development](#repository-layout-and-development)
- [Limits of this version](#limits-of-this-version)

## Quickstart

Requirements: Node 22.18 or newer, and Chromium (the live view and takeover use the
Chrome DevTools Protocol, so this version is Chromium only).

```bash
git clone https://github.com/astytimestwo/automatio.git && cd automatio
npm install
npm run build
npm test                      # 92 tests; needs a Chromium that Playwright can launch
```

The `npx selfheal` commands further down work only from inside this clone, after the build.
Anywhere else, `npx` would look for the npm package of that name, which is someone else's.

If Playwright's own Chromium does not run on your system (Alpine Linux, for example),
install Chromium from your package manager and point the examples and tests at it:

```bash
export SELFHEAL_CHROMIUM_PATH=/usr/bin/chromium
```

Run an example against the mock billing portal that ships with the repository:

```bash
npm run portal                         # terminal 1: http://localhost:4100
node examples/export-invoice.ts        # terminal 2
```

That run has no healer, so a step that breaks simply fails. Give it one in either way.

**Heal with your AI agent (no API key).** Register the MCP server once, then ask the
agent in plain words:

```bash
claude mcp add selfheal -- node /path/to/automatio/packages/debugger/bin/selfheal.mjs mcp   # Claude Code; inside this repository .mcp.json already does it
```

> Run examples/export-invoice.ts with selfheal and heal whatever breaks.

The agent calls `start_run`, then `wait_for_run`. When a step fails it receives the
step, a numbered list of the page's elements and an annotated screenshot, and answers
with `answer_heal` by pointing at numbers. The engine builds the locator, performs the
step, checks the post-condition and caches the result. See
[Healing through your agent](#healing-through-your-agent-mcp).

**Heal with a model API (unattended).** Set a key for Google Gemini, the reference
provider, and run the script as usual:

```bash
npm install @google/genai              # Google's SDK; only this path needs it
export GEMINI_API_KEY=...
node scripts/env-check.ts              # one real call, to confirm the key and model work
node examples/export-invoice.ts
```

The SDK is an optional peer dependency. Healing through your agent, an
OpenAI-compatible endpoint or a command installs nothing beyond the library and `zod`.

## The API

```ts
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';
import { z } from 'zod';

const InvoiceList = z.array(z.object({
  number: z.string().regex(/^INV-\d{4}$/),
  customer: z.string().min(2),
  amount: z.number().positive(),
  status: z.enum(['Open', 'Paid', 'Overdue', 'Draft']),
}));

const browser = await chromium.launch();
const page = await browser.newPage();
const h = await selfheal(page, { workflow: 'export-invoice' });

await h.goto('http://localhost:4100/login');
await h.fill('Email field', '#email', 'ops@example.com');
await h.fill('Password field', '#password', process.env.PORTAL_PASSWORD!, { secret: true });
await h.click('Sign in button', 'button.login-submit', { expect: { url: /dashboard/ } });
await h.click('Invoices link in the sidebar', 'nav.sidebar a[href="/invoices"]');

const invoices = await h.extract('Invoice table rows', InvoiceList, {
  rows: 'table.invoice-table tbody tr',
  fields: {
    number: 'td:nth-child(1) a',
    customer: 'td:nth-child(2)',
    amount: { selector: 'td:nth-child(5)', parse: 'number' },
    status: 'td:nth-child(6)',
  },
});

await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });
await h.click('Submit payment button', '#pay-now', { risk: 'high' });
const run = await h.done();   // { status, steps, heals, llmCalls, costUsd, output, summary, traceDir, … }
```

What matters about it:

1. **Every action has a plain-language intent.** A selector says where an element used to
   be. The intent says what it is. The healer needs the second; the debugger uses it as
   the step's label.
2. **Step keys are stable.** A key is the workflow name plus the slug of the intent, with
   `#2`, `#3` when the same intent repeats. Source line numbers are not part of it, so
   editing the script does not orphan the cache.
3. **Your code is never rewritten.** The authored selector stays in the source. Heals go
   to a sidecar file, `.selfheal/<workflow>.json`.
4. **Post-conditions say what success looks like.** `expect` accepts `url`, `visible`,
   `hidden`, `download`, `value` and `text`. A heal is trusted, and cached, only when the
   step's post-condition holds, so put one on every step that matters. It is the
   strongest protection against a heal that clicks the wrong thing.
5. **The raw `page` stays usable.** Actions taken on it directly are not healed.
6. **With healing off, or with no key, it is a passthrough.** A step waits as long as
   plain Playwright would (`timeouts.stepMs`, 30 s by default) and then fails with a
   clear error. Adopting the library does not make a working script fail.
7. **`extract` returns validated data.** The rows selector and each field selector go
   through the same healing path as any other target. Data that does not pass the Zod
   schema fails the run and reports the Zod error paths.

Steps: `goto`, `click`, `fill`, `select`, `check`, `uncheck`, `press`, `hover`,
`waitFor`, `extract`, `done`. Step options: `expect`, `risk: 'high' | 'low'`, `secret`,
`timeoutMs`, `heal: false`, `optional`. A selector may be a string in Playwright's
dialect or a descriptor such as `{ by: 'label', text: 'Billing email' }`.

## How healing works

**Fast path.** Each step takes one look at the page (one round trip: how many elements
match, is the match visible, enabled, covered), acts through Playwright, and checks its
post-condition. No model call, no screenshot, no tree capture. The only thing recorded
is a small fingerprint of the element (role, accessible name, tag, text, a few stable
attributes), which later tells the healer what it is looking for.

**Detecting failure.** Left alone, Playwright waits 30 seconds for a missing element.
The engine waits `timeouts.detectMs` (2.5 s by default) instead, and that budget only
runs down while the page is quiet: while documents, scripts or data requests are in
flight, the engine keeps waiting, up to `timeouts.detectMaxMs`. A page that is merely
slow therefore does not turn into a paid heal. The failure is then classified, because
the remedy differs:

| Class | Meaning |
|---|---|
| `not-found` | nothing matches the selector |
| `ambiguous` | more than one element matches |
| `covered` | found, but another element is on top of it |
| `hidden` | found, but not visible |
| `disabled` | found, but disabled or not editable |
| `postcondition` | the action ran, but the expected result did not happen |
| `invalid-data` | extraction read the page, but the data did not validate |

**The heal.**

1. *Capture.* A pruned accessibility tree (interactive elements, plus the text and
   landmarks needed to tell them apart), each with a short number, built from CDP
   `Accessibility.getFullAXTree` and `DOMSnapshot.captureSnapshot`. And a screenshot with
   the same numbers drawn on the same elements. Both are size-capped.
2. *Point, don't write.* The model returns the number of the target and of anything in
   the way, as JSON validated with Zod. It never writes a selector. Its possible answers
   are: target found, blocked by something (with how to dismiss it: click a numbered
   element, or press Escape), hidden inside a collapsed menu, **absent**, or unsure.
   "Absent" is a legitimate answer and fails the step cleanly; a healer that always
   finds something eventually clicks the wrong thing.
3. *Locate.* The engine builds the replacement locator itself from the element the model
   pointed at, trying candidates in order of durability: test ids, role and accessible
   name, label, placeholder, visible text, then CSS from stable attributes. Class names
   and ids that look machine-generated are never used. The first candidate that resolves
   to exactly that element and nothing else is kept. A positional selector is the last
   resort and is marked `fragile`.
4. *Validate.* The new locator goes through the same path as an authored one: it must
   resolve to one visible, enabled element that suits the action; the action must run;
   the post-condition must hold. A plain link whose destination contradicts the step's
   expected URL is rejected without being clicked.
5. *Cache.* Only then is the heal written. If validation fails, the model gets one more
   attempt with the failure fed back, then the step fails with full diagnostics.

**Blockers.** When a modal, banner or widget is in the way, the engine dismisses it and
retries the existing selector first, because it is usually still correct. The dismissal
is saved as a handler; on later runs it fires without a model call, and only when its
trigger element is the thing covering the step's target. A dismissal is a click the
script never asked for, so it is tightly limited: the control must be inside a dialog or
inside whatever the probe saw on top of the target; it may not be a link to another
page, a control the risk rules would gate, or a form's submit button; and if the click
navigates the page anyway, healing stops for that step.

**Never twice.** Once a step's action has reached the page, it is never dispatched again
on the same control: not by a retry after a blocker, not by a second heal attempt, not
by the final plain wait. A timed-out click that Playwright reports as performed counts
as performed.

**The cache.** One human-readable JSON file per workflow, keys sorted, written
atomically, meant to be committed and reviewed: a heal is in effect a code change made
by a model. Each entry keeps the authored selector, the healed locator as a
framework-neutral descriptor (`{ "by": "role", "role": "button", "name": "Download PDF" }`),
the fingerprint, when and by which model it was healed, what it cost, and a short
history. Resolution order for a step: cached heal, then authored selector, then a new
heal. If a cached heal stops working and the authored selector works again, the stale
heal is dropped.

**Moving heals into the script.** The cache keeps a run alive when a selector breaks;
later you may want the fix in the code itself. `promote` does that as a reviewed edit:

```bash
npx selfheal promote src            # prints a diff; changes nothing
npx selfheal promote src --write    # edits the files, clears those heals from the cache
```

```diff
-  await h.click('Export Invoice button', '.invoice-toolbar button:has-text("Export Invoice")', { expect: { download: true } });
+  await h.click('Export Invoice button', { by: 'role', role: 'button', name: 'Download PDF', exact: true }, { expect: { download: true } });
```

It finds a step by its intent and its written selector and replaces only the selector.
It edits a line only when both are plain literals in the source and match what the cache
recorded. Everything else is listed with the reason and the healed locator to paste:
steps whose text is built from variables (the healed locator would hard-code one value),
selectors held in a variable, scripts edited since the heal, heals that open a menu
first, locators marked fragile (`--include-fragile` overrides), extraction fields, steps
that run several times where only some runs needed a heal, and two workflows that healed
one line differently. It runs no model and no browser, and never writes without `--write`.

**Cost.** Cost is the token usage the API returned, including reasoning tokens,
multiplied by a price table that records where and when each price was read
(`DEFAULT_PRICES` in `packages/core/src/cost.ts`). A model with no price entry is refused
rather than priced by guess. Cost is tracked per heal, per step and per run and shown to
four decimal places. Two limits stop a broken portal from producing a bill:
`budget.maxRunUsd` (default $0.05) and `budget.maxHealsPerRun` (default 10).

## Configuration

```ts
await selfheal(page, {
  workflow: 'export-invoice',          // required: names the cache file

  heal: 'auto',                        // 'off' never calls a model
  model: 'gemini-2.5-flash-lite',      // default: cheapest listed model with image input and JSON output
  apiKey: process.env.GEMINI_API_KEY,  // default
  vision: 'auto',                      // 'never' sends the element list only, no screenshot
  redact: ['.customer-notes'],         // elements dropped from the list and blacked out of screenshots
  minConfidence: 0.5,

  timeouts: { detectMs: 2500, detectMaxMs: 10000, actionMs: 5000, expectMs: 5000, stepMs: 30000, modelMs: 20000 },
  budget: { maxRunUsd: 0.05, maxHealsPerRun: 10, maxAttemptsPerStep: 2 },
  context: { maxTreeChars: 9000, maxRefs: 220, maxImagePx: 1024, maxImageViewports: 2, jpegQuality: 60 },
  cache: { dir: '.selfheal', mode: 'readwrite' },          // 'readonly' uses heals but never writes; 'off'
  trace: { enabled: true, frameIntervalMs: 200, keep: 30 },  // traces go to <cache dir>/traces
  risk: { heuristics: true, unattended: 'fail' },            // see Human takeover
  reporter: 'line',                                          // one line per step on stderr; 'none'
  prices: {},                                                // add or override model prices
  hooks: {},                                                 // approveHeal, onGate
});
```

`detectMs` is a trade-off. Too short, and slow pages pay for heals. Too long, and
recovery drags. Detection time and recovery time are reported separately everywhere.

Environment variables:

| Variable | Effect |
|---|---|
| `GEMINI_API_KEY` | key for the built-in Gemini provider |
| `SELFHEAL_HEAL=off` | turn healing off without touching the script |
| `SELFHEAL_MODEL` | model id |
| `SELFHEAL_PROVIDER` | `gemini` (default), `agent`, `openai`, `command` |
| `SELFHEAL_AGENT_DIR`, `SELFHEAL_AGENT_TIMEOUT_MS` | where heal requests wait for an agent, and for how long; set by `start_run` |
| `SELFHEAL_BASE_URL`, `SELFHEAL_API_KEY` | endpoint and key for `openai` (fall back to `OPENAI_BASE_URL`, `OPENAI_API_KEY`) |
| `SELFHEAL_PROVIDER_COMMAND`, `SELFHEAL_PROVIDER_INPUT` | command and input format (`prompt` or `json`) for `command` |
| `SELFHEAL_CACHE_DIR`, `SELFHEAL_TRACE_DIR` | where the cache and traces go |
| `SELFHEAL_CHROMIUM_PATH`, `SELFHEAL_CHROMIUM_ARGS` | used only by the examples, tests and chaos runner in this repository |

**In CI.** Commit `.selfheal/*.json`. Use `cache: { mode: 'readonly' }` if the job must
not write. With no debugger attached, a gated step fails with a clear message; nothing
ever waits for a human who is not there.

## What is sent to the model

Only when a step has failed and a heal starts, and only this:

- the step's intent, its action type, the selector that failed and the failure class;
- the fingerprint from an earlier successful run, if there is one;
- the page URL and title;
- the pruned element list: roles, accessible names, short text, placeholders, link
  destinations. **Never the value of a form field.**
- one JPEG screenshot of the page region around the viewport, with numbered boxes
  (not sent with `vision: 'never'`).

Never sent: cookies, storage, network data, request or response bodies, your script.

Where it goes depends on the healer. With a model API it goes to that provider. On the
agent path the same context is written to a local directory (`.selfheal/agent/`, ignored
by git) and handed to your agent harness, and from there to whichever model that harness
uses.

Secrets:

- Mark a step `secret: true` and its value is registered before it is typed. It is
  scrubbed from every event, trace file, log line, error message and heal context.
  Password fields are treated as secret whether or not you say so.
- In the page itself, a password field already shows bullets. For a secret typed into
  an ordinary text field (a card number, an API key) the engine adds a style rule
  through DevTools that makes that field render bullets as well. No element or attribute
  of the page changes. The secret therefore never appears in the live view, in trace
  frames or in a heal screenshot. If the rule cannot be applied, frames are withheld
  while the value is visible, and the engine says so.
- Heal screenshots additionally black out password fields, fields holding a registered
  secret, and everything matching `redact`.

The exact context sent and the response received are saved with each heal in the trace
directory (`heals/<id>/context.json`, `tree.txt`, `screenshot.jpg`, `response.json`), so
you can audit what left the machine. The Gemini request is made with `store: false`.

Page content is untrusted input. A page can contain text that reads like instructions.
The prompt puts page content in a delimited data section and tells the model it is data,
but the real protection is structural: the answer can only name numbers from the list
that was sent and choose from a fixed set of outcomes. It cannot navigate, type text,
write a selector or decide whether a step is risky, and whatever it points at still has
to pass validation and the step's post-condition.

## Security notes

- **The debugger is a remote control for a browser that may be logged in to something.**
  It binds to `127.0.0.1` only. Every WebSocket connection and every API call needs a
  random per-session token, compared in constant time. `Host` and `Origin` headers are
  checked, so a web page cannot reach it through DNS rebinding or a cross-site request.
  Do not forward its port to another machine.
- **Traces contain screenshots of the pages you automate.** They are local files under
  `.selfheal/traces/`, which gets its own `.gitignore`. Treat them like the data they
  show. The debugger serves only trace files from a trace directory (the event log,
  frames, heal artifacts), never anything else on disk.
- **The cache file is reviewed code.** A heal changes what your script clicks. Read the
  diff before merging it, especially entries marked `fragile`.
- **Risk gates are deterministic.** The model never decides whether a step is risky, and
  a healed step that is high-risk still goes through the gate.
- **CAPTCHAs are never solved or bypassed**, in any mode. They always go to a human.
- **No telemetry.** Nothing leaves the machine except the heal request described above.

## The debugger

```bash
npx selfheal debug ./script.ts          # prints a URL; open it and press Run
npx selfheal trace .selfheal/traces/<run id>   # open a saved run and scrub through it
```

Inside this repository use `npm run debug -- examples/export-invoice.ts` and
`npm run trace -- <dir>`.

The engine lives in your script's process and is the only thing that touches the page.
The debugger is a separate local process that serves the UI and relays messages. The
engine is an event source: the live UI, the trace on disk, the terminal reporter and the
eval runner all consume the same typed, versioned stream (`packages/protocol`).

- **Top bar:** workflow, Run, Pause, Take over, Hand Back, status, elapsed time, heals, cost.
- **Steps:** status, intent and duration. A healing step turns amber and reads
  "Selector failed → Self-healing". Afterwards it carries a `healed` tag. Gated steps
  show a lock.
- **Live view:** screencast frames on a canvas, with the engine's target rectangles in a
  layer above it. Nothing is injected into the automated page. The box turns red where
  the element was expected, amber while the model call is in flight, then moves onto the
  new element and turns green. Blockers are outlined in their own style and shown being
  dismissed.
- **Inspector:** *Timeline* (the event log); *Heal* (failure class, authored selector
  against new locator as a diff, the annotated screenshot that was sent, the element
  list, the model's reason, tokens, cost, latency, each validation check); *Output*
  (validated JSON as a table with a raw toggle, or Zod errors by path); *Cache* (entries,
  each deletable, with what this run patched marked).
- **End of run:** one line of measured values, in this form:
  `Healed in 1.8s · Cost: $0.0030 · Cached for next run`.

Shortcuts: `R` run, `P` pause or resume, `T` take over, `H` hand back, `J`/`K` or arrows
for steps, `1`–`4` for inspector tabs, `C` for the chaos view.

Every run writes a trace directory: the event log, sampled frames, and for each heal the
exact context, response, token counts, cost and latency. A saved trace replays in the
same UI, from the same events, so a 2 AM failure can be read the next morning.

**A report you can attach.** `report` packs one run into a single HTML file: the steps,
each heal with its annotated screenshot, element list, checks and timings, the output,
the cache, and the scrubbable replay.

```bash
npx selfheal report                         # the latest run under .selfheal/traces
npx selfheal report <trace directory> -o report.html --max-frames 100
```

It is the same UI in a read-only mode, fed from data inside the file. It opens from
disk with no server, and its content security policy allows no network access at all,
so it suits a CI artifact or an email. A run of a dozen steps is about 1 MB; frames are
the bulk, and when there are more than `--max-frames` (default 200) the ones just before
each step, heal and gate are kept first. Paths under the project and your home directory
are shortened. A report holds what the trace holds, screenshots of the visited pages
included: secrets were already blanked when the trace was written, but everything else
on those pages is in the file, so share it as you would share the screenshots.

## Human takeover

A step waits for a human when:

- the author marked it `risk: 'high'`, or
- a deterministic rule fires: the target is a submit control in a form with
  payment-like fields; its accessible name matches a pattern (pay, purchase, place
  order, confirm, delete, transfer, and a few more); or a CAPTCHA widget is on the page.

`risk: 'low'` switches the rules off for one step. The patterns are configurable under
`risk`.

At a gate the engine stops acting. The debugger shows exactly what it will do next
("Next: click "Submit payment"") and offers **Hand Back**, **Skip step** and **Abort**.
While you have control, the live view takes pointer, wheel, keyboard and paste input and
forwards it through CDP; the engine performs no page actions, so only one side writes at
a time. **Take over** works at any moment and stops the engine at the next step
boundary.

On Hand Back the engine re-reads the page. If the gated step's post-condition already
holds because you did it yourself, the step is marked as done by a human and the run
continues. Otherwise the engine performs the step.

With no debugger attached, `risk.unattended` decides: `fail` (default) fails the step
with a clear message, `proceed` performs it, `skip` skips it. A CAPTCHA always fails
unattended.

## Healing through your agent (MCP)

`selfheal mcp` serves the Model Context Protocol on standard input and output. With it,
the agent that drives a run is also its healer: there is no model API and no key.

```bash
claude mcp add selfheal -- node /path/to/automatio/packages/debugger/bin/selfheal.mjs mcp   # Claude Code
```

```json
{ "mcpServers": { "selfheal": { "command": "npx", "args": ["selfheal", "mcp"] } } }
```

**The run loop.**

| Tool | What it does |
|---|---|
| `start_run` | starts a script in the background, with heal requests routed to the agent; returns a run id |
| `wait_for_run` | waits for the run: returns the next heal request (rules, the step, the numbered element list, the annotated screenshot as an image), or the final result with every step, failure and heal |
| `answer_heal` | answers one heal request by pointing at element numbers |
| `stop_run` | stops the run |

The agent gets exactly what an API model would get: the same instructions, the same
element list, the same screenshot, the same answer schema. Its answer goes through the
same checks: only numbers that were sent, a locator built by the engine, validation by
performing the step, the post-condition, the risk gates. An agent cannot write a
selector or decide that a risky step is safe any more than an API model can.

**Inspecting and reviewing.**

| Tool | What it does |
|---|---|
| `run_script` | runs a script to the end, unattended, with whatever healer its environment configures |
| `list_runs`, `get_run` | saved runs; one run explained step by step |
| `get_heal` | what one heal sent and received, with the annotated screenshot as an image |
| `list_heals` | the selector cache; each heal also as a descriptor and a Playwright expression, ready to paste into the script |
| `delete_heal` | removes one heal from the cache |
| `export_report` | writes the single-file HTML report for a run and returns its path |
| `promote_heals` | the diff that moves cached heals into the script source; applies it only with `write: true` |
| `chaos_scoreboard` | the latest measured scoreboard |

A typical task: "the nightly export failed; find out why, heal it, and move the heals
into the script".

**Without MCP.** The same loop exists as commands, for harnesses that run shell
commands and for trying it by hand:

```bash
npx selfheal agent start ./script.ts                 # prints a run id
npx selfheal agent wait <run>                        # next heal request, or the final result
npx selfheal agent answer <run> <heal> '{"outcome":"target","target_ref":12, … }'
node scripts/mcp-call.mjs --list                     # in this repository: call any MCP tool by hand
```

Underneath, both are one small file protocol (`packages/protocol/src/agent.ts`): the
engine parks a request in a directory and waits for an answer file. All state is on
disk, so a harness may restart its MCP server in the middle of a run.

**What this path cannot do.**

- It needs an agent attached. Nothing answers at 2 AM in CI; use a model API there.
  A request that nobody answers within `answer_timeout_seconds` (default 300) fails the
  step cleanly.
- It is slower. An agent's turn takes seconds to tens of seconds; a small API model
  answers in about one.
- Its cost is unknown. A harness does not report token usage, so the UI and the
  scoreboard say "not reported" instead of showing a number. The limit on heals per run
  still applies; the spend cap cannot.
- Risk gates are not handed to the agent. A gated step fails unattended or waits in the
  debugger, as on every other path.

## Other models and hooks

**Another model API.** The healer sits behind a small interface (`HealProvider`: heal
context in, validated answer with token usage and latency out). Besides the agent path
and Gemini, two more providers ship:

```ts
import { CommandProvider, OpenAiCompatibleProvider, selfheal } from 'selfheal';

// Any endpoint that speaks the OpenAI chat-completions format: hosted APIs, gateways,
// local servers such as Ollama, LM Studio or vLLM.
const provider = new OpenAiCompatibleProvider({ baseUrl: 'http://localhost:11434/v1', model: 'my-vision-model' });
await selfheal(page, {
  workflow: 'export-invoice',
  provider,
  prices: { 'my-vision-model': { inputPerMTok: 0, outputPerMTok: 0, source: 'local model', asOf: '2026-12-01' } },
});

// Any command: the heal request goes to its standard input, the JSON answer comes back
// on standard output.
new CommandProvider({ command: ['my-agent', '--print'] });
```

The same choice can be made without touching the script, through `SELFHEAL_PROVIDER`
(`agent`, `gemini`, `openai`, `command`) and the variables in the table above. A
provider that reports no token usage shows cost as "not reported". The OpenAI-compatible
and command providers are tested against a mock endpoint and a stand-in command, not
against real models.

**Hooks.**

```ts
await selfheal(page, {
  workflow: 'export-invoice',
  hooks: {
    // After a heal passed validation, before it is written to the cache.
    approveHeal: (heal) => !heal.fragile,
    // When a step is gated for risk. Never called for a CAPTCHA.
    onGate: (gate) => (gate.reason === 'name-pattern' && process.env.CI ? 'fail' : undefined),
  },
  onEvent: (event) => { /* the same event stream the debugger gets */ },
});
```

## The chaos suite

The suite is how the tool earns trust. It is in `packages/chaos`.

**The portal.** A fictional SaaS billing portal ("Tallyfield") served locally: login,
dashboard, invoice list, invoice detail with an Export Invoice action, a settings form,
a payment form with a mock CAPTCHA. It keeps server-side state, so it knows what
actually happened.

**Mutations** are seeded, composable transforms applied when a page is served. The same
list and seed always give the same page.

**Scenarios.** `npm run chaos:list`:

| # | Scenario | Expected |
|---|---|---|
| 1 | Baseline, no mutation (control: zero LLM calls, $0) | pass |
| 2 | All CSS classes renamed to hashed names | pass |
| 3 | IDs renamed and test-id attributes stripped | pass |
| 4 | Export button moved to a different region | pass |
| 5 | Export button relabelled ("Download PDF") | pass |
| 6 | Button swapped for a link or a `div` with a button role | pass |
| 7 | Export action inside an overflow menu (stretch) | pass or clean failure |
| 8 | Cookie consent banner covering part of the page | pass |
| 9 | Promo modal on load | pass |
| 10 | Modal that appears after a delay, mid-run | pass |
| 11 | Sticky chat widget overlapping the target | pass |
| 12 | Invoice table re-rendered as cards | pass |
| 13 | Table columns reordered | pass |
| 14 | Form field names and ids changed, labels kept | pass |
| 15 | Labels replaced by placeholders | pass |
| 16 | Decoy "Export all" beside the relabelled real button | pass |
| 17 | Hidden or disabled duplicate of the target | pass |
| 18 | Slow load with skeleton placeholders (must not trigger a paid heal) | pass |
| 19 | Classes renamed, button moved, promo modal (the demo) | pass |
| 20 | Target removed entirely (negative control) | clean failure |

**Scoring is from ground truth, never from the engine's own report.** A run passes when
the portal server's record of what happened and the extracted data both match the
scenario's expected result. Any action the workflow never asks for (clicking "Export
all", voiding an invoice, following a promo's call to action, opening a page that is not
on the path) makes the run a **false heal**, whatever the script reported. So does a
reported success that the portal did not see, and so do silently swapped fields.

Each scenario runs cold (empty cache), then warm (reusing the cache the cold run
produced), each with its own cache directory. Seeds are split into the one used while
building the engine (`1`) and two held-out seeds that were never run during development
(`31337`, `271828`); results are reported separately.

**Fairness.** `core` does not import from `chaos` and contains no portal-specific
strings. The workflows' selectors are written the way people write them against a site
they do not control, not chosen to be easy to heal.

```bash
npm run chaos                               # all scenarios, all seeds; needs GEMINI_API_KEY
npm run chaos -- --provider agent           # an AI agent answers the heal requests; no key
npm run chaos -- --scenarios 5,19 --seeds 1 # a subset (does not update the README)
npm run chaos -- --provider heuristic       # no model: a word-matching test adapter
```

With `--provider agent` the suite parks each heal request in `.chaos/agent` and an agent
answers with `selfheal agent wait .chaos/agent` and `selfheal agent answer …`. That is a
real measurement of healing success and false heals; cost is not reported on that path.

The `heuristic` form exists to exercise the pipeline offline. Its output is written to a
separate file, marked **not measured**, and never published anywhere.

Results go to `results/scoreboard.json` and `results/scoreboard.md`, and update live in
the debugger's Chaos view while the suite runs.

## Scoreboard

<!-- scoreboard:start -->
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

<!-- scoreboard:end -->

**How to read it.**

- *What was measured.* The suite parked each heal request; a Claude Sonnet subagent
  running in Claude Code answered it with `selfheal agent wait` and `selfheal agent
  answer`, in four shifts of fresh subagents. Each healer was given the two commands and
  told not to read any file of this repository: it saw the rules, the element list and
  the screenshot of each request, and nothing else. It was never told whether an answer
  worked.
- *What "held-out" means.* Seeds 31337 and 271828 were chosen after the engine was
  written and were run exactly once, for this table, with the engine frozen. Seed 1 was
  used during development; its results (20 of 20, 0 false heals) are in
  [`results/dev-seed/`](results/dev-seed/).
- *What it does not tell you.* Cost: an agent reports no token usage, so every cost is
  `n/r`, not reported. API latency: the recovery times above are mostly the agent's own
  turn time (about 6 s); a small model behind an API answers faster. Other models: one
  model family was tested. Other sites: this is one fictional portal with 20 kinds of
  change; real sites will be harder in ways the suite does not cover.
- *Scenario 10* (delayed modal) passed with zero calls: the steps finished before the
  modal appeared. It shows that the engine was not disturbed, not that it healed.
- *The negative control* (scenario 20) is a success when it fails cleanly. It asks the
  model again on the warm run, because a clean failure leaves nothing to cache.

**Measured without any model**, on the build machine (a Samsung Galaxy S10, ARM64,
Alpine Linux; one browser round trip costs about 16 ms there, so expect a desktop to be
several times faster):

| Measurement | Value | How |
|---|---|---|
| Fast-path overhead, navigation-heavy workflow | about 70–80 ms per step (2.3 s plain Playwright, 3.15 s wrapped, 12 steps) | `npm run overhead` |
| Fast-path overhead, step on the same page | about 25–30 ms per step (one extra look at the page) | `npm run overhead` |
| Engine share of a recovery, excluding the model | about 1.2 s for "dismiss a modal and relocate a moved button": capture 0.4 s, dismissal 0.4 s, locate 0.1 s, validate 0.25 s | stage timings in the Heal tab |
| Detection | 2.7 s median with the default `timeouts.detectMs` of 2.5 s | the scoreboard above |
| Input to updated frame during takeover | about 210–330 ms | browser test, includes up to 40 ms of test polling |
| LLM calls on an unchanged page | 0 | asserted in `packages/chaos/test/engine.e2e.test.ts` |

## The demo

```bash
npm run build
npm run demo            # starts the portal, the debugger and the example script
npm run demo:reset      # restores the portal and clears the cache, to repeat a take
```

`demo` prints two URLs. The first is the demo page: the invoice page's HTML and CSS in
an editor beside a live preview, with a **Break it** button that applies the scenario 19
mutations (classes renamed, export button moved, promo modal) and a **Reset** button.
You can also break the page by hand in the editor. The second is the debugger.

The sequence: break the portal, press Run, the Export step turns amber
("Selector failed → Self-healing"), the modal is dismissed, the box moves onto the
relocated button and turns green, the cache entry appears as "patched this run", the
run finishes, the Output tab holds the validated invoice table, and the summary line
appears.

Every number on screen is measured from the run you are watching. With the default
settings, expect about 2.5 s of detection before the amber state, then the recovery
itself: the model call plus the engine's share (about 1.2 s on the phone this was built
on; less on a desktop). If you want the amber state sooner on camera, lower
`timeouts.detectMs` in `examples/export-invoice.ts`; do not edit what is displayed.

## Repository layout and development

```
packages/protocol   Zod schemas: events, controls, cache file, frames, wire messages; the brand name
packages/core       engine: step API, failure detection, healer, validation, cache, cost,
                    driver interface, Playwright adapter, providers          (npm name: selfheal)
packages/debugger   local server, web UI, CLI (debug, trace, report, promote, mcp, agent)
packages/chaos      mock portal, mutation engine, scenarios, eval runner, demo
examples/           export-invoice.ts, billing-ops.ts, pay-invoice.ts
scripts/            env-check, fast-path overhead, UI screenshot checks, rename
```

`core` talks to the browser through a small driver interface (`packages/core/src/driver.ts`):
resolve a locator descriptor, act, run a function on the matches, open a CDP session.
Only the Playwright adapter exists, and no Playwright type crosses that boundary.
Screencast, input dispatch and the accessibility tree are CDP calls, so they are already
framework-neutral; a Puppeteer adapter needs only that one file.

```bash
npm run build       # tsc (strict) for all packages, type-check and bundle the UI
npm test            # build, then node --test: unit tests and browser tests
npm run test:only   # tests without rebuilding
npm run env-check   # Chromium under Playwright, screenshot, screencast, AX tree, one model call
npm run overhead    # fast-path overhead against plain Playwright
```

Tests cover locator generation, validation of model answers, cache resolution order,
cost arithmetic, risk rules, coordinate mapping, redaction, ground-truth scoring, and,
in a real browser, the engine against the portal and the debugger UI driven end to end.
The heal path is tested with test adapters only; they are in `selfheal/testing` and
their provider names start with `test:`.

Dependencies are kept lean and none needs a native build: the library depends on `zod`
only, and the debugger adds `ws`. `@google/genai` is an optional peer dependency, needed
only for the Gemini provider and loaded when a heal starts. `preact` and `esbuild` are
used at build time.

Building on Alpine Linux: Playwright's downloaded browsers are glibc builds and do not
run on musl. Install Chromium and a font package with `apk`, set
`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` for `npm install`, and set `SELFHEAL_CHROMIUM_PATH`.
If you run as root in a container, pass `SELFHEAL_CHROMIUM_ARGS=--no-sandbox`; that
setting belongs to the test harness and is never a library default.

## Limits of this version

- Chromium only. Playwright only (the driver interface is ready for Puppeteer).
- The element list covers the main document. Content inside iframes and shadow roots is
  not listed yet, so a target there can be probed but not healed.
- The direct model-API path is unmeasured: see [Scoreboard](#scoreboard). The Gemini
  adapter is written against the type definitions of `@google/genai` 3.6.1 (the
  Interactions API, structured output by JSON Schema, minimum thinking level for models
  that have one) and the model list and prices read from Google's documentation on
  2026-12-01, but no real call has been made with it. The measured results come from
  the agent path.
- A scenario that fails cleanly has nothing to cache, so its warm run asks the model
  again each time.
- A heal is validated by performing the step. A wrong first attempt can therefore click
  a wrong element before the post-condition rejects it; the chaos suite counts exactly
  that as a false heal. Post-conditions, the link-destination check and the risk gates
  reduce it; they do not make it impossible.
- A heal that a human completed at a gate is not cached: the engine never exercised the
  locator, so nothing was proven about it. The next run heals again.
- This code has had one independent review (ten findings, all fixed and covered by
  tests). It has not had a security audit.
- Steps for file upload and drag and drop are not wrapped. Use the raw `page` for them.

## Licence

MIT. See [LICENSE](LICENSE).
