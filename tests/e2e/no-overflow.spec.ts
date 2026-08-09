import { expect, test } from '@playwright/test';
import { createRun, openConference } from './helpers.js';

type Page = import('@playwright/test').Page;

/** Document-level overflow probe: no element may hang off the viewport
 *  horizontally and the document must not scroll sideways. */
async function expectNoHorizontalOverflow(page: Page, width: number) {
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
  expect(info.overflowers, `overflow at ${width}px`).toEqual([]);
}

test('no document-level horizontal overflow at any supported width (directive §16.6)', async ({ page }) => {
  const run = await createRun(page);
  const widths = [1920, 1600, 1440, 1280, 1100, 960];

  // Preparation desk (the new-run landing surface).
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(400);
    await expectNoHorizontalOverflow(page, width);
  }

  // Conference room (the proceedings stream surface).
  await page.setViewportSize({ width: 1280, height: 900 });
  await openConference(page, run.id);
  await page.reload();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(400);
    await expectNoHorizontalOverflow(page, width);
  }
});
