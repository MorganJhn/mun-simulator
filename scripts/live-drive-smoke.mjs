// Smoke: verify the app loads and the create-run entry is present.
import { chromium } from '@playwright/test';

const browser = await chromium.launch({ headless: true, executablePath: '/home/ubuntu/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome' });
const page = await browser.newPage();
const consoleErrors = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
page.on('pageerror', (err) => consoleErrors.push(`PAGEERROR: ${err.message}`));

await page.goto('http://127.0.0.1:4311/#runs', { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
console.log('title:', await page.title());
console.log('create-run buttons:', await page.getByRole('button', { name: 'Create run' }).count());
console.log('body snippet:', (await page.locator('body').innerText()).slice(0, 400).replace(/\n+/g, ' | '));
console.log('console errors:', JSON.stringify(consoleErrors, null, 1));
await browser.close();
