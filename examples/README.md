# Examples

All three run against the mock billing portal. Start it first: `npm run portal`.

| Script | What it shows |
|---|---|
| `export-invoice.ts` | Sign in, extract the invoice list with a Zod schema, export one invoice. The demo workflow. |
| `billing-ops.ts` | The export workflow plus a settings form. This is what the chaos suite runs. |
| `pay-invoice.ts` | A CAPTCHA and a high-risk submit: the run stops and waits for a human in the debugger. |

Run one directly (`node examples/export-invoice.ts`) or under the debugger
(`npx selfheal debug examples/export-invoice.ts`).

Environment: `PORTAL_URL` (default `http://localhost:4100`), `GEMINI_API_KEY` to enable
healing, and `SELFHEAL_CHROMIUM_PATH` if Playwright's own Chromium does not run on your system.
