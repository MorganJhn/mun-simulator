/**
 * Operator console regression e2e (corrective revision §11.1): the web
 * application is an operator-only console (C14) — no Public View mode
 * control exists, private operator capabilities still render, and a
 * tokenless build FAILS CLOSED at bootstrap instead of shipping a
 * spectator/public workspace.
 */
import { expect, test } from '@playwright/test';
import { createRun, openConference } from './helpers.js';

test.describe('operator console (C14; corrective revision §1-§3)', () => {
  test('the app header exposes no View mode control and no Operator/Public toggle', async ({ page }) => {
    await createRun(page);
    await page.reload();
    await expect(page.locator('.app-header')).toBeVisible();

    // The old SegmentedControl was a role=group labelled "View mode".
    await expect(page.getByRole('group', { name: 'View mode' })).toHaveCount(0);
    // No Operator/Public segmented toggle anywhere in the header.
    await expect(page.locator('.app-header__view')).toHaveCount(0);
    await expect(page.locator('.app-header').getByRole('button', { name: 'Operator' })).toHaveCount(0);
    await expect(page.locator('.app-header').getByRole('button', { name: 'Public' })).toHaveCount(0);
  });

  test('the operator console uses an application shell with run context', async ({ page }) => {
    await createRun(page);
    await page.reload();

    await expect(page.locator('.app-shell--command-centre')).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Application' })).toBeVisible();
    await expect(page.locator('.app-context-bar')).toBeVisible();
  });

  test('the operator workspace never applies the public grid class', async ({ page }) => {
    await createRun(page);
    await page.reload();
    await expect(page.locator('.workspace-grid')).toBeVisible();
    await expect(page.locator('.workspace-grid--public')).toHaveCount(0);
  });

  test('private operator capabilities render: chair actions, participation, integrity', async ({ page }) => {
    // The operator-only panels (chair procedure, participation, integrity)
    // live in the workspace controls rail, which renders only once the run
    // leaves the preparation desk — drive the conference surface.
    const run = await createRun(page);
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.workspace-grid')).toBeVisible();

    // Chair procedure section (operator-only data) is not gated behind a UI
    // mode; the integrity line is operator-authenticated.
    await expect(page.locator('.chair-trigger')).toBeVisible();
    await expect(page.getByRole('button', { name: /Chair actions/ })).toBeVisible();
    await expect(page.locator('.workspace-integrity')).toBeVisible();
    await expect(page.locator('.ws-participation')).toBeVisible();
    // The old "not visible in this view" private-inspector guard is gone —
    // the stream renders its private activity rows at default density.
    await expect(page.getByText(/not visible in this view/i)).toHaveCount(0);
  });

  test('tokenless build fails closed with the operator-configuration error', async ({ page }) => {
    let up = false;
    try {
      const response = await fetch('http://127.0.0.1:4414/');
      up = response.ok;
    } catch {
      up = false;
    }
    test.skip(!up, 'tokenless preview server (port 4414) is not running');

    await page.goto('http://127.0.0.1:4414/#runs');
    await expect(page.getByRole('heading', { name: 'Operator access required' })).toBeVisible();
    await expect(page.getByText('Operator token is not configured')).toBeVisible();
    // No app shell, no workspace, no run queries.
    await expect(page.locator('.app-header')).toHaveCount(0);
    await expect(page.locator('.workspace-grid')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Create run' })).toHaveCount(0);
  });
});
