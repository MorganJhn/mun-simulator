import { expect, test } from '@playwright/test';
import { advance, createRun, openMore } from './helpers.js';

test.describe('diagnostics (spec §20.2, §20.3)', () => {
  async function openCalls(page: import('@playwright/test').Page) {
    await openMore(page, 'Diagnostics');
    await page.getByLabel('Diagnostics sections').getByRole('button', { name: 'Calls' }).click();
    await expect(page.locator('.call-row').first()).toBeVisible();
  }

  test('keeps State panels above 320 px at 1600 and stacks them at 1100', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'advance_one_step', run.id);
    await advance(page, 'advance_one_step', run.id);
    await openMore(page, 'Diagnostics');
    const sections = page.getByLabel('Diagnostics sections');
    await expect(sections.getByRole('button', { name: 'State', exact: true })).toHaveClass(/is-active/);
    await page.setViewportSize({ width: 1600, height: 1000 });
    const procedure = page.locator('.diag-panel').filter({ has: page.getByText('Procedure', { exact: true }) }).first();
    await expect(procedure).toBeVisible();
    const widths = await page.locator('.diag-panel').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().width)));
    expect(widths.length).toBeGreaterThanOrEqual(3);
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(320);
    const ddWidth = await procedure.locator('.definition-list__row dd').first().evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(ddWidth).toBeGreaterThanOrEqual(420);
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(page.locator('.diag-panel').first()).toBeVisible();
    // At 1100 the State grid is single-column (max-width: 1279px rule); the
    // app rail and page padding leave ~985 px per panel.
    const stacked = await page.locator('.diag-panel').evaluateAll((els) => els.every((el) => el.getBoundingClientRect().width > 900));
    expect(stacked).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('keeps call-row primary cells separated and secondary metrics as separate elements', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await openCalls(page);
    const row = page.locator('.call-row').first();
    const gaps = await row.locator('.call-row__primary > *').evaluateAll((cells) => {
      const rects = cells.map((el) => el.getBoundingClientRect());
      const result: number[] = [];
      for (let i = 1; i < rects.length; i += 1) result.push(Math.round(rects[i]!.left - rects[i - 1]!.right));
      return result;
    });
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(8);
    const secondaryParts = await row.locator('.call-row__secondary > *').count();
    expect(secondaryParts).toBeGreaterThanOrEqual(3);
  });

  test('populates the right detail at 1600 and switches to a 620 px sheet at 1100', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await openCalls(page);
    await expect(page.locator('.calls-detail.calls-detail--empty')).toBeVisible();
    await page.locator('.call-row').first().click();
    await expect(page.locator('.calls-detail:not(.calls-detail--empty)')).toBeVisible();
    await expect(page.locator('.calls-detail').getByRole('button', { name: 'Summary', exact: true })).toBeVisible();
    await expect(page.locator('.call-row.is-selected')).toHaveCount(1);
    await page.setViewportSize({ width: 1100, height: 900 });
    const sheet = page.getByRole('dialog', { name: /France|China|United States|India|Russia/ });
    await expect(sheet).toBeVisible();
    expect(await sheet.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(620);
    await expect(sheet.getByRole('button', { name: 'Summary', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });

  test('shows at most one request and one response action in Raw', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await openCalls(page);
    await page.locator('.call-row').first().click();
    const detail = page.locator('.calls-detail:not(.calls-detail--empty)');
    await detail.getByRole('button', { name: 'Raw' }).click();
    await expect(detail.getByText('Raw payloads')).toBeVisible();
    const requests = await detail.getByRole('button', { name: /Open request/ }).count();
    const responses = await detail.getByRole('button', { name: /Open response/ }).count();
    expect(requests).toBeLessThanOrEqual(1);
    expect(responses).toBeLessThanOrEqual(1);
    const recorded = await detail.getByText('Not recorded').count();
    expect(requests + responses + recorded).toBeGreaterThanOrEqual(1);
  });
});
