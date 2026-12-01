// UI check (uses the word-matching TEST adapter, never a model): looks at the demo editor page and checks that presets and hand edits reach the portal.
import { chromium } from 'playwright';
import { chromiumLaunchOptions, startPortal } from '@selfheal/chaos';
const portal = await startPortal({ demo: true });
portal.setDemoInfo({ debuggerUrl: 'http://127.0.0.1:4600/?token=example' });
const browser = await chromium.launch(chromiumLaunchOptions());
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(portal.url + '/demo');
await page.waitForFunction(() => (document.getElementById('html') as HTMLTextAreaElement).value.length > 100);
await page.waitForTimeout(800);
await page.screenshot({ path: '.chaos/shots/20-demo-base.png' });
await page.click('#preset');
await page.waitForFunction(() => !(document.getElementById('html') as HTMLTextAreaElement).value.includes('invoice-toolbar'));
await page.waitForTimeout(1200);
await page.screenshot({ path: '.chaos/shots/21-demo-broken.png' });
const frame = page.frameLocator('#frame');
console.log('modal in preview:', await frame.locator('[role=dialog]').count(), 'export button text:', await frame.locator('button', { hasText: 'Export Invoice' }).count());
// A hand edit: relabel the button in the HTML editor.
await page.evaluate(() => { const t = document.getElementById('html') as HTMLTextAreaElement; t.value = t.value.replace('Export Invoice', 'Download PDF'); t.dispatchEvent(new Event('input')); });
await page.waitForTimeout(1500);
console.log('after hand edit: Download PDF buttons:', await frame.locator('button', { hasText: 'Download PDF' }).count(), 'state:', await page.locator('#state').innerText());
await page.screenshot({ path: '.chaos/shots/22-demo-edited.png' });
await page.click('#reset');
await page.waitForFunction(() => (document.getElementById('html') as HTMLTextAreaElement).value.includes('invoice-toolbar'));
console.log('after reset: mutations', JSON.stringify(portal.getMutations().mutations), 'errors:', errors.length ? errors : 'none');
await browser.close(); await portal.stop();
