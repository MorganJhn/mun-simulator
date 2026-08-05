import { expect, test } from '@playwright/test';

test('no document-level horizontal overflow at any supported width (directive §16.6)', async ({ page }) => {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  const created = page.waitForResponse((response) => response.url().endsWith('/api/v1/runs') && response.request().method() === 'POST' && response.status() === 201);
  await page.getByRole('dialog', { name: 'Create run' }).getByRole('button', { name: 'Create run' }).click();
  await created;
  await page.waitForURL(/#workspace$/);
  await page.waitForTimeout(1500);

  for (const width of [1920, 1600, 1440, 1280, 1100, 960]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(400);
    const info = await page.evaluate(() => {
      const overflowers: Array<{ tag: string; cls: string; right: number; left: number }> = [];
      document.querySelectorAll('body *').forEach((el) => {
        if (el.classList.contains('skip-link')) return;
        const r = el.getBoundingClientRect();
        if (r.right > window.innerWidth + 1 || r.left < -1) {
          const tag = el.tagName.toLowerCase();
          const cls = typeof el.className === 'string' ? el.className.slice(0, 70) : '';
          if (!overflowers.some((o) => o.cls === cls && o.tag === tag)) overflowers.push({ tag, cls, right: Math.round(r.right), left: Math.round(r.left) });
        }
      });
      return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, overflowers: overflowers.slice(0, 10) };
    });
    console.log(`OVERFLOW-CHECK @${width} ` + JSON.stringify(info));
    expect(info.overflowers, `overflow at ${width}px`).toEqual([]);
  }
});
