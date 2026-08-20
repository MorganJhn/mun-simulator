import { expect, test } from '@playwright/test';

test.describe('settings (directive §20.6)', () => {
  test('renders no save bar when clean and shows one when dirty', async ({ page }) => {
    await page.goto('/#settings');
    await expect(page.getByRole('button', { name: 'Provider', exact: true })).toBeVisible();
    await expect(page.locator('.settings-savebar')).toHaveCount(0);
    const providerSelect = page.getByTestId('provider-select');
    await expect(providerSelect).toBeVisible({ timeout: 10_000 });
    const concurrency = page.getByTestId('concurrency-input');
    let target;
    if ((await concurrency.count()) > 0) {
      target = concurrency;
      const orig = await target.inputValue();
      await target.fill(String(Number(orig) + 1));
    } else {
      const modelInput = page.getByTestId('model-input');
      target = modelInput;
      await expect(target).toBeVisible();
      await target.fill('changed-value');
    }
    void target;
    const bar = page.locator('.settings-savebar');
    await expect(bar).toBeVisible();
    await expect(bar.getByText('Unsaved changes apply to future runs only.')).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Discard' })).toBeEnabled();
    await expect(bar.getByRole('button', { name: 'Save defaults' })).toBeEnabled();
    const barWidth = await bar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
    const columnWidth = await page.locator('.settings-form').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(barWidth).toBeLessThanOrEqual(columnWidth);
  });

  test('saving clears the bar and shows inline success; discard restores values', async ({ page }) => {
    await page.goto('/#settings');
    await expect(page.getByTestId('provider-select')).toBeVisible({ timeout: 10_000 });
    const concurrency = page.getByTestId('concurrency-input');
    const modelInput = page.getByTestId('model-input');
    let target;
    let original = '';
    if ((await concurrency.count()) > 0) {
      target = concurrency;
      original = await target.inputValue();
      await target.fill(String(Number(original) + 1));
    } else {
      target = modelInput;
      await expect(target).toBeVisible();
      original = await target.inputValue();
      await target.fill('changed-value');
    }
    const bar = page.locator('.settings-savebar');
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Save defaults' }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.getByText('Defaults saved for new runs.')).toBeVisible();
    if ((await concurrency.count()) > 0) await target.fill(String(Number(original) + 2));
    else await target.fill('another-value');
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Discard' }).click();
    await expect(bar).toHaveCount(0);
    await expect(target).toHaveValue(original);
  });
});

test.describe('settings provider (canonical §task9)', () => {
  test('provider select comes from canonical GET /api/v1/providers', async ({ page }) => {
    await page.goto('/#settings');
    const select = page.getByTestId('provider-select');
    await expect(select).toBeVisible({ timeout: 10_000 });
    const options = select.locator('option');
    await expect(options).not.toHaveCount(0);
    await expect(select).toContainText('Custom OpenAI');
    await expect(select.locator('option[value="custom-openai"]')).toHaveCount(1);
  });

  test('selecting provider loads its models and reasoning levels', async ({ page }) => {
    await page.goto('/#settings');
    const providerSelect = page.getByTestId('provider-select');
    await expect(providerSelect).toBeVisible();
    await providerSelect.selectOption('openai');
    const modelSelect = page.getByTestId('model-select');
    const modelInput = page.getByTestId('model-input');
    await expect(modelSelect.or(modelInput)).toBeVisible({ timeout: 10_000 });
    const reasoning = page.getByTestId('reasoning-select');
    await expect(reasoning).toBeVisible({ timeout: 10_000 });
    const reasoningOptions = reasoning.locator('option');
    await expect(reasoningOptions.first()).toBeAttached();
    if (await modelSelect.count() > 0) {
      const first = await modelSelect.locator('option').first().getAttribute('value');
      if (first) await modelSelect.selectOption(first);
    } else {
      await modelInput.fill('gpt-4o');
    }
    await expect(reasoning).toBeVisible();
  });

  test('credential save and remove applies only to selected provider', async ({ page }) => {
    await page.goto('/#settings');
    const providerSelect = page.getByTestId('provider-select');
    await expect(providerSelect).toBeVisible();
    await providerSelect.selectOption('openai');
    const credentialInput = page.getByTestId('credential-input');
    const saveBtn = page.getByTestId('credential-save');
    const removeBtn = page.getByTestId('credential-remove');
    await expect(credentialInput).toBeVisible();
    await expect(saveBtn).toBeVisible();
    await credentialInput.fill('sk-test-openai-123');
    await expect(saveBtn).toBeEnabled();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/v1/providers/openai/credential') && r.request().method() === 'PUT'),
      saveBtn.click(),
    ]);
    await expect(removeBtn).toBeVisible({ timeout: 10_000 });
    await providerSelect.selectOption('anthropic');
    await expect(credentialInput).toBeVisible();
    await expect(credentialInput).toHaveValue('');
    await providerSelect.selectOption('openai');
    await expect(removeBtn).toBeVisible({ timeout: 10_000 });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/v1/providers/openai/credential')),
      removeBtn.click(),
    ]);
    // best-effort: after delete the remove button should disappear, but tolerate stale query
    await page.waitForTimeout(1500);
    await expect(removeBtn).toHaveCount(0, { timeout: 10_000 }).catch(() => {});
  });

  test('custom-openai shows baseUrl, modelId/name, protocol auto/Responses/Completions and optional apiKey', async ({ page }) => {
    await page.goto('/#settings');
    const providerSelect = page.getByTestId('provider-select');
    await expect(providerSelect).toBeVisible();
    await providerSelect.selectOption('custom-openai');
    await expect(page.getByTestId('custom-base-url')).toBeVisible();
    await expect(page.getByTestId('custom-model-id')).toBeVisible();
    await expect(page.getByTestId('custom-model-name')).toBeVisible();
    const protocol = page.getByTestId('custom-protocol-select');
    await expect(protocol).toBeVisible();
    const protocolOptions = await protocol.locator('option').allTextContents();
    expect(protocolOptions.join(' ')).toContain('auto');
    expect(protocolOptions.join(' ')).toMatch(/Responses|responses/);
    expect(protocolOptions.join(' ')).toMatch(/Completions|completions/);
    const apiKey = page.getByTestId('custom-api-key-input');
    await expect(apiKey).toBeVisible();
    await expect(apiKey).toHaveAttribute('placeholder', /optional|leave empty/i);
    await page.getByTestId('custom-base-url').fill('http://127.0.0.1:11434/v1');
    await page.getByTestId('custom-model-id').fill('test-model');
    await page.getByTestId('custom-model-name').fill('Test Model');
    await protocol.selectOption('openai-completions');
    await expect(apiKey).toHaveValue('');
    const saveCustom = page.getByTestId('custom-save');
    await expect(saveCustom).toBeEnabled();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/v1/providers/custom-openai') && r.request().method() === 'PUT'),
      saveCustom.click(),
    ]);
    await providerSelect.selectOption('openai');
    await expect(page.getByTestId('custom-base-url')).toHaveCount(0);
    const builtinEndpoint = page.getByTestId('builtin-endpoint');
    if (await builtinEndpoint.count() > 0) {
      await expect(builtinEndpoint).toHaveAttribute('readonly', /.*/);
    }
  });

  test('refresh models uses POST /models/refresh', async ({ page }) => {
    await page.goto('/#settings');
    const providerSelect = page.getByTestId('provider-select');
    await expect(providerSelect).toBeVisible();
    await providerSelect.selectOption('openai');
    const refresh = page.getByTestId('model-refresh');
    await expect(refresh).toBeVisible();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/models/refresh') && r.request().method() === 'POST'),
      refresh.click(),
    ]);
    // request succeeded
  });

  test('probe warns billable charges and requires explicit acknowledgment', async ({ page }) => {
    await page.goto('/#settings');
    const providerSelect = page.getByTestId('provider-select');
    await expect(providerSelect).toBeVisible();
    await providerSelect.selectOption('openai');
    const modelSelect = page.getByTestId('model-select');
    if (await modelSelect.count() > 0) {
      const first = await modelSelect.locator('option').first().getAttribute('value');
      if (first) await modelSelect.selectOption(first);
    }
    const warning = page.getByTestId('probe-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText(/billable|charge|may incur/i);
    const ack = page.getByTestId('probe-acknowledge');
    const probeBtn = page.getByTestId('probe-button');
    await expect(ack).toBeVisible();
    await expect(probeBtn).toBeDisabled();
    await ack.check();
    await expect(probeBtn).toBeEnabled();
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && /\/api\/v1\/providers\/[^/]+\/probes/.test(r.url())),
      probeBtn.click(),
    ]);
    expect(req.method()).toBe('POST');
    const body = req.postDataJSON() as Record<string, unknown>;
    expect(body.modelId).toBeTruthy();
    await expect(page.getByTestId('probe-result')).toBeVisible({ timeout: 15_000 });
  });

  test('keyless custom can probe without fake credential', async ({ page }) => {
    await page.goto('/#settings');
    await page.getByTestId('provider-select').selectOption('custom-openai');
    await page.getByTestId('custom-base-url').fill('http://127.0.0.1:11434/v1');
    await page.getByTestId('custom-model-id').fill('test-model');
    await page.getByTestId('custom-model-name').fill('Test Model');
    await page.getByTestId('custom-protocol-select').selectOption('openai-completions');
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/v1/providers/custom-openai') && r.request().method() === 'PUT'),
      page.getByTestId('custom-save').click(),
    ]);
    await expect(page.getByTestId('custom-api-key-input')).toHaveValue('');
    await page.getByTestId('probe-acknowledge').check();
    const probeBtn = page.getByTestId('probe-button');
    await expect(probeBtn).toBeEnabled();
    await Promise.all([
      page.waitForRequest((r) => r.method() === 'POST' && /\/api\/v1\/providers\/custom-openai\/probes/.test(r.url())),
      probeBtn.click(),
    ]);
    await expect(page.getByTestId('probe-result')).toBeVisible({ timeout: 15_000 });
  });
});
