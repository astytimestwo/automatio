// Run by the debugger in tests: the export workflow with the word-matching TEST adapter.
import { ACCOUNT, EXPORT_TARGET, chromiumLaunchOptions, exportInvoice, readInvoices, signIn } from '@selfheal/chaos';
import { chromium } from 'playwright';
import { selfheal } from 'selfheal';
import { HeuristicProvider } from '../../dist/dev/heuristic.js';

const inner = new HeuristicProvider();
const delay = Number(process.env.TEST_MODEL_DELAY ?? '0');
const provider = {
  name: inner.name,
  model: inner.model,
  heal: async (request: Parameters<HeuristicProvider['heal']>[0]) => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    return inner.heal(request);
  },
};
const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const h = await selfheal(page, { workflow: 'export-invoice', provider, reporter: 'none', cache: { dir: process.env.TEST_CACHE_DIR! }, trace: { dir: process.env.TEST_TRACE_DIR! } });
try {
  await signIn(h, process.env.PORTAL_URL!, { email: ACCOUNT.email, password: ACCOUNT.password });
  await readInvoices(h);
  await exportInvoice(h, EXPORT_TARGET);
  await h.done();
} catch (error) {
  console.error(String((error as Error).message).split('\n')[0]);
  process.exitCode = 1;
} finally {
  await browser.close();
}
