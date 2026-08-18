// Verify attach flow: full run view in sessionStorage -> review surface renders.
import { chromium } from '@playwright/test';

const browser = await chromium.launch({ headless: true, executablePath: '/home/ubuntu/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (err) => console.log('PAGEERROR:', err.message.slice(0, 200)));
const res = await page.request.get('http://127.0.0.1:4310/api/v1/runs/run_2b6f29c930d44095bbcdb46b4cf34014', { headers: { Authorization: 'Bearer dev-operator-token' } });
const runView = await res.json();
await page.addInitScript((value) => { sessionStorage.setItem('mun-harness:selected-run', JSON.stringify(value)); }, runView);
await page.goto('http://127.0.0.1:4311/#preparation', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(6000);
console.log('rows:', await page.locator('.prep-delegate-row').count());
console.log('metrics:', (await page.locator('.prep-metrics').innerText().catch(() => '(missing)')).replace(/\s+/g, ' '));
console.log('approve btn:', await page.getByRole('button', { name: 'Approve & open conference' }).count(), 'enabled:', await page.getByRole('button', { name: 'Approve & open conference' }).isEnabled().catch(() => false));
console.log('header-status:', await page.locator('.header-status').innerText().catch(() => '(missing)'));
await page.screenshot({ path: 'var/live-run/diag-attach.png' });
await browser.close();
