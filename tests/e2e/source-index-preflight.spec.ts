import { expect, test } from '@playwright/test';

const scenarioId = 'undp-waste-trade-2025';

const failedStatus = {
  scenarioId,
  model: { id: 'builtin-minilm-l6-v2', label: 'Built-in MiniLM', fingerprint: 'failed-fingerprint' },
  state: 'failed',
  totalResources: 2,
  indexedResources: 0,
  pendingResourceIds: ['source-a', 'source-b'],
  error: 'The previous indexing attempt failed.',
};

const readyStatus = {
  scenarioId,
  model: { id: 'builtin-minilm-l6-v2', label: 'Built-in MiniLM', fingerprint: 'ready-fingerprint' },
  state: 'ready',
  totalResources: 2,
  indexedResources: 2,
  pendingResourceIds: [],
};

const indexingStatus = {
  ...readyStatus,
  state: 'indexing',
  indexedResources: 1,
  pendingResourceIds: ['source-b'],
  activeResourceId: 'source-b',
};

async function openPreflight(page: import('@playwright/test').Page, sourceError?: string) {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  const createSheet = page.getByRole('dialog', { name: 'Create run' });
  await expect(createSheet).toBeVisible();
  await createSheet.getByRole('button', { name: 'Review run' }).click();
  const reviewSheet = page.getByRole('dialog', { name: 'Review run' });
  if (sourceError) await expect(reviewSheet.getByText(sourceError)).toBeVisible();
  await reviewSheet.getByRole('button', { name: 'Start preparation' }).click();
  const preflight = page.getByRole('dialog', { name: 'Prepare source search' });
  await expect(preflight).toBeVisible();
  return preflight;
}

test.describe('source-index preflight', () => {
  test('starts after a failed index retry becomes ready', async ({ page }) => {
    await page.route(`**/api/v1/scenarios/${scenarioId}/source-index`, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(failedStatus) });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(readyStatus) });
    });

    await page.goto('/#runs');
    await page.getByRole('button', { name: 'Create run' }).first().click();
    const createSheet = page.getByRole('dialog', { name: 'Create run' });
    await expect(createSheet).toBeVisible();
    await createSheet.getByRole('button', { name: 'Review run' }).click();
    const reviewSheet = page.getByRole('dialog', { name: 'Review run' });
    await expect(reviewSheet.getByText('The previous indexing attempt failed.')).toBeVisible();
    await reviewSheet.getByRole('button', { name: 'Start preparation' }).click();

    const createRequest = page.waitForRequest((request) => {
      if (request.method() !== 'POST' || !request.url().endsWith('/api/v1/runs')) return false;
      const body = request.postDataJSON() as { sourceSearch?: { mode?: string; modelFingerprint?: string } };
      return body.sourceSearch?.mode === 'adaptive_hybrid' && body.sourceSearch.modelFingerprint === 'ready-fingerprint';
    });

    const preflight = page.getByRole('dialog', { name: 'Prepare source search' });
    await expect(preflight).toBeVisible();
    await preflight.getByRole('button', { name: 'Index resources and start' }).click();

    await createRequest;
    await expect(preflight).toHaveCount(0);
  });

  test('does not start after cancelling a pending retry', async ({ page }) => {
    await page.route(`**/api/v1/scenarios/${scenarioId}/source-index`, async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(failedStatus) });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(readyStatus) });
    });
    let starts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/v1/runs')) starts += 1;
    });

    const preflight = await openPreflight(page, failedStatus.error);
    await preflight.getByRole('button', { name: 'Index resources and start' }).click();
    await preflight.getByRole('button', { name: 'Cancel' }).click();

    await page.waitForTimeout(500);
    expect(starts).toBe(0);
  });

  test('stops waiting when a retry reports a new indexing failure', async ({ page }) => {
    const retryFailure = { ...failedStatus, error: 'The retry failed while embedding source-b.' };
    let statusRequests = 0;
    await page.route(`**/api/v1/scenarios/${scenarioId}/source-index`, async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(indexingStatus) });
        return;
      }
      statusRequests += 1;
      const status = statusRequests === 1 ? failedStatus : retryFailure;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
    });

    const preflight = await openPreflight(page, failedStatus.error);
    await preflight.getByRole('button', { name: 'Index resources and start' }).click();

    await expect(preflight.getByText(retryFailure.error)).toBeVisible();
    await expect(preflight.getByRole('button', { name: 'Index resources and start' })).toBeEnabled();
  });

  test('starts exactly once when a missing index progresses to ready', async ({ page }) => {
    let statusRequests = 0;
    await page.route(`**/api/v1/scenarios/${scenarioId}/source-index`, async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify(indexingStatus) });
        return;
      }
      statusRequests += 1;
      const status = statusRequests === 1
        ? { ...indexingStatus, state: 'missing', indexedResources: 0, pendingResourceIds: ['source-a', 'source-b'] }
        : readyStatus;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(status) });
    });
    let starts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/v1/runs')) starts += 1;
    });

    const preflight = await openPreflight(page);
    await preflight.getByRole('button', { name: 'Index resources and start' }).click();
    await expect.poll(() => starts).toBe(1);
    await page.waitForTimeout(700);
    expect(starts).toBe(1);
  });
});
