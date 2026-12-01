// Opens a standalone report from disk and saves a screenshot of it.
//   node scripts/ui/report-shot.ts <report.html> <out.png> [tab 1-4]
import { pathToFileURL } from 'node:url';
import { chromiumLaunchOptions } from '@selfheal/chaos';
import { chromium } from 'playwright';

const [file, out, tab = '2'] = process.argv.slice(2);
if (!file || !out) throw new Error('usage: report-shot.ts <report.html> <out.png> [tab]');
const browser = await chromium.launch(chromiumLaunchOptions());
try {
  const context = await browser.newContext({ viewport: { width: 1500, height: 880 }, offline: true });
  const page = await context.newPage();
  await page.goto(pathToFileURL(file).href);
  await page.waitForFunction(() => (window as unknown as { __debuggerState(): { frameCount: number } }).__debuggerState().frameCount > 0);
  await page.keyboard.press(tab);
  await page.waitForTimeout(600);
  await page.screenshot({ path: out });
} finally {
  await browser.close();
}
