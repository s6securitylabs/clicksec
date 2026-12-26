import { writeFile } from 'node:fs/promises';
import { expect, type Page, test } from '@playwright/test';

import type { PipelinePreviewResult } from '../../../src/pipelines/types';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const fixtures = {
  schemaVersion: 1,
  fixtures: [
    {
      id: 'accepted',
      body: 'Synthetic sign-in accepted',
      attributes: { app: 'login' },
    },
    {
      id: 'health',
      body: 'Synthetic health check',
      attributes: { app: 'health' },
    },
  ],
};

const select = async (page: Page, label: string, value: string) => {
  await page.getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('option', { name: value, exact: true }).click();
};

// Authentication stays out of traces and automatic screenshots. Successful
// screenshots below contain only this test's synthetic pipeline and records.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

test('editing a saved pipeline changes its real Collector sample preview', async ({
  page,
  playwright,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() =>
    localStorage.setItem('TanstackQueryDevtools.open', 'false'),
  );
  await page.goto('/login');
  await page.getByLabel('Email').fill(required('CLICKSEC_REFERENCE_EMAIL'));
  await page
    .getByLabel('Password', { exact: true })
    .fill(required('CLICKSEC_REFERENCE_PASSWORD'));
  await page.locator('[data-test-id="submit"]').click();
  await page.waitForURL(url => !url.pathname.startsWith('/login'));
  await page.goto('/pipelines');

  const created = page.waitForResponse(
    response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/pipelines',
  );
  await page
    .getByRole('button', { name: 'Create pipeline', exact: true })
    .first()
    .click();
  const createResponse = await created;
  expect(createResponse.status()).toBe(201);
  const pipeline = await createResponse.json();
  const name = `Sample preview ${testInfo.workerIndex}-${Date.now()}`;
  await page.getByRole('textbox', { name: 'Pipeline name' }).fill(name);
  await page
    .getByRole('button', { name: 'Remove processor', exact: true })
    .click();

  const retain = async (name: string, value: unknown) => {
    const path = testInfo.outputPath(`${name}.json`);
    await writeFile(path, JSON.stringify(value, null, 2));
    await testInfo.attach(name, { path, contentType: 'application/json' });
  };

  const save = async (receipt: string) => {
    const saved = page.waitForResponse(
      response =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === `/api/pipelines/${pipeline.id}`,
    );
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.enabled).toBe(false);
    await retain(receipt, body);
    await page.reload();
    await page.getByRole('button', { name, exact: true }).click();
    await expect(
      page.getByRole('textbox', { name: 'Pipeline name' }),
    ).toHaveValue(name);
    return body;
  };
  const preview = async (receipt: string) => {
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await page
      .getByRole('textbox', { name: 'Fixture records', exact: true })
      .fill(JSON.stringify(fixtures, null, 2));
    const completed = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname ===
          `/api/pipelines/${pipeline.id}/preview`,
    );
    await page.getByRole('button', { name: /^Run preview/ }).click();
    const response = await completed;
    const body: PipelinePreviewResult = await response.json();
    await retain(receipt, { status: response.status(), body });
    expect(response.status(), JSON.stringify(body)).toBe(200);
    expect(body.collectorVersion).toBe('v0.167.0');
    expect(body.definitionHash).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      page.getByRole('heading', { name: 'Preview result', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Collector v0.167.0', { exact: true }),
    ).toBeVisible();
    return body;
  };

  const empty = await save('saved-without-processors');
  expect(empty.processors).toEqual([]);
  const unmodified = await preview('unprocessed-collector-result');
  expect(unmodified.summary).toEqual({ received: 2, kept: 2, dropped: 0 });
  expect(
    unmodified.results.map(item =>
      item.status === 'kept' ? item.after.body : undefined,
    ),
  ).toEqual(fixtures.fixtures.map(item => item.body));
  await page.getByRole('button', { name: 'Close pipeline preview' }).click();

  await select(page, 'Processor preset to add', 'enrich/static');
  await page
    .getByRole('button', { name: 'Add processor', exact: true })
    .click();
  await page
    .getByRole('textbox', { name: 'Enrichment key 1' })
    .fill('environment');
  await page
    .getByRole('textbox', { name: 'Enrichment value 1' })
    .fill('private-evaluation');
  await select(page, 'Processor preset to add', 'filter/drop');
  await page
    .getByRole('button', { name: 'Add processor', exact: true })
    .click();
  await page
    .getByRole('textbox', { name: 'Attribute key', exact: true })
    .fill('app');
  await page
    .getByRole('textbox', { name: 'Drop when value is 1' })
    .fill('health');
  const edited = await save('saved-with-processing');
  expect(edited.processors).toEqual([
    {
      preset: 'enrich/static',
      attributes: [{ key: 'environment', value: 'private-evaluation' }],
    },
    {
      preset: 'filter/drop',
      scope: 'record',
      attribute: 'app',
      values: ['health'],
    },
  ]);
  await page
    .getByRole('heading', { name: 'Processors', exact: true })
    .evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({
    path: testInfo.outputPath('synthetic-pipeline-editor.png'),
    fullPage: true,
  });
  const processed = await preview('edited-collector-result');
  expect(processed.definitionHash).not.toBe(unmodified.definitionHash);
  expect(processed.summary).toEqual({ received: 2, kept: 1, dropped: 1 });
  const kept = processed.results[0];
  expect(kept.status).toBe('kept');
  if (kept.status !== 'kept')
    throw new Error('Expected the accepted record to remain');
  expect(kept.after.body).toBe(fixtures.fixtures[0].body);
  expect(kept.after.attributes?.environment).toBe('private-evaluation');
  expect(processed.results[1].status).toBe('dropped');
  await expect(page.getByText('Kept: 1', { exact: true })).toBeVisible();
  await expect(page.getByText('Dropped: 1', { exact: true })).toBeVisible();
  await page
    .getByRole('heading', { name: 'Preview result', exact: true })
    .evaluate(element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({
    path: testInfo.outputPath('synthetic-pipeline-preview.png'),
    fullPage: true,
  });

  const unauthenticated = await playwright.request.newContext({
    baseURL: required('CLICKSEC_REFERENCE_BASE_URL'),
  });
  try {
    const response = await unauthenticated.post(
      `/api/pipelines/${pipeline.id}/preview`,
      { data: fixtures },
    );
    expect(response.status()).toBe(401);
    await retain('unauthenticated-refusal', { status: response.status() });
  } finally {
    await unauthenticated.dispose();
  }

  const foreignId = required('CLICKSEC_REFERENCE_FOREIGN_PIPELINE_ID');
  expect(foreignId).toMatch(/^[a-f0-9]{24}$/);
  const foreignRead = await page.request.get(`/api/pipelines/${foreignId}`);
  const foreignPreview = await page.request.post(
    `/api/pipelines/${foreignId}/preview`,
    { data: fixtures },
  );
  expect(foreignRead.status()).toBe(404);
  expect(foreignPreview.status()).toBe(404);
  await retain('other-team-refusals', {
    read: foreignRead.status(),
    preview: foreignPreview.status(),
  });
  expect(errors).toEqual([]);
});
