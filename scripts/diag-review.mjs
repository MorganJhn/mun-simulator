// Diagnose the preparation_review page: console/pageerrors + rendered state.
import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const browser = await chromium.launch({ headless: true, executablePath: '/home/ubuntu/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (msg) => { if (msg.type() === 'error') console.log('CONSOLE:', msg.text().slice(0, 300)); });
page.on('pageerror', (err) => console.log('PAGEERROR:', err.message, '\n  ', (err.stack ?? '').split('\n').slice(0, 6).join('\n   ')));
await page.goto('http://127.0.0.1:4311/#preparation', { waitUntil: 'networkidle' });
await page.waitForTimeout(4000);
console.log('url:', page.url());
console.log('prep-delegate-rows:', await page.locator('.prep-delegate-row').count());
console.log('prep-metrics:', await page.locator('.prep-metrics').innerText().catch(() => '(missing)'));
console.log('header-status:', await page.locator('.header-status').innerText().catch(() => '(missing)'));
console.log('error boundary present:', await page.locator('.error-boundary, [role="alert"]').count());
await page.screenshot({ path: 'var/live-run/diag-review.png' });
console.log('shot saved');
await browser.close();
