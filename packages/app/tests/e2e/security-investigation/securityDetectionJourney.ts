import { z } from 'zod';
import type { DetectionCorrelation } from '@hyperdx/common-utils/dist/detectionCorrelation';
import { expect, type Page } from '@playwright/test';

export type SecurityDetectionContext = {
  page: Page;
  fixture: { baseURL: string };
  prepared: { from: string; to: string };
};

export async function authorSecurityDetection(
  proof: SecurityDetectionContext,
  input: {
    name: string;
    predicate: string;
    correlation?: DetectionCorrelation;
  },
) {
  const { page, fixture } = proof;
  await page.goto(`${fixture.baseURL}/detections/new`);
  await page.getByLabel('Detection name', { exact: true }).fill(input.name);
  await page
    .getByRole('combobox', { name: 'Saved search', exact: true })
    .click();
  await page
    .getByRole('option', { name: 'Owned aliased security search', exact: true })
    .click();
  await page
    .getByLabel('First-stage predicate', { exact: true })
    .fill(input.predicate);
  await page.getByLabel('Threshold', { exact: true }).fill('1');
  await page
    .getByRole('combobox', { name: 'Notification destination', exact: true })
    .click();
  await page
    .getByRole('option', {
      name: 'Owned security receiver (generic)',
      exact: true,
    })
    .click();
  if (input.correlation) {
    await page
      .getByRole('combobox', { name: 'Detection shape', exact: true })
      .click();
    await page
      .getByRole('option', {
        name:
          input.correlation.shape === 'ordered-pair.v1'
            ? 'Ordered pair on one entity'
            : 'Co-occurrence on one entity',
        exact: true,
      })
      .click();
    await page
      .getByLabel('Entity expression', { exact: true })
      .fill(input.correlation.entityExpression);
    await page
      .getByLabel('Correlation interval (minutes)', { exact: true })
      .fill(String(input.correlation.withinMinutes));
    await page
      .getByLabel('Second-stage predicate', { exact: true })
      .fill(input.correlation.secondWhere);
  }
  const created = page.waitForResponse(
    response =>
      response.url().endsWith('/api/detections') &&
      response.request().method() === 'POST',
  );
  await page
    .getByRole('button', { name: 'Save disabled draft', exact: true })
    .click();
  const response = await created;
  expect(response.status()).toBe(200);
  const id = z
    .object({
      data: z.object({
        _id: z.string(),
        version: z.literal(1),
        enabled: z.literal(false),
      }),
    })
    .parse(await response.json()).data._id;
  await expect(page).toHaveURL(new RegExp(`/detections/${id}$`));
  await expect(
    page.getByRole('button', { name: 'Enable detection', exact: true }),
  ).toBeDisabled();
  return id;
}

export async function previewSecurityDetection(
  proof: SecurityDetectionContext,
  id: string,
) {
  const { page, fixture, prepared } = proof;
  if (new URL(page.url()).pathname !== `/detections/${id}`)
    await page.goto(`${fixture.baseURL}/detections/${id}`);
  await page
    .getByRole('tab', { name: 'Definition and test', exact: true })
    .click();
  await page
    .getByLabel('Preview from (UTC)', { exact: true })
    .fill(prepared.from);
  await page.getByLabel('Preview to (UTC)', { exact: true }).fill(prepared.to);
  const result = page.waitForResponse(
    response =>
      response.url().endsWith('/api/detections/preview') &&
      response.request().method() === 'POST',
  );
  await page
    .getByRole('button', { name: 'Test detection', exact: true })
    .click();
  return result;
}

export async function testAndEnableSecurityDetection(
  proof: SecurityDetectionContext,
  id: string,
) {
  const response = await previewSecurityDetection(proof, id);
  expect(response.status()).toBe(200);
  const result = z
    .object({
      data: z.object({
        evaluated: z.number().positive(),
        wouldFireCount: z.number().positive(),
      }),
    })
    .parse(await response.json()).data;
  await expect(
    proof.page.getByText(
      `${result.evaluated} windows evaluated · ${result.wouldFireCount} would fire`,
      { exact: true },
    ),
  ).toBeVisible();
  const enabled = proof.page.waitForResponse(response =>
    response.url().endsWith(`/api/detections/${id}/enabled`),
  );
  await proof.page
    .getByRole('button', { name: 'Enable detection', exact: true })
    .click();
  expect((await enabled).status()).toBe(200);
  await expect(
    proof.page.getByRole('button', { name: 'Disable detection', exact: true }),
  ).toBeVisible();
}

export async function attachSecurityFinding(
  proof: SecurityDetectionContext,
  id: string,
  entity?: string,
) {
  const { page, fixture } = proof;
  await page.goto(`${fixture.baseURL}/detections/${id}`);
  await page
    .getByRole('tab', { name: 'Findings and delivery', exact: true })
    .click();
  const entry = entity
    ? page.getByText(new RegExp(`^entity:${entity} · value`)).locator('..')
    : page;
  await expect(
    entry.getByText('This check wrote a message about it', { exact: true }),
  ).toBeVisible();
  await entry
    .getByRole('button', { name: 'Investigate finding', exact: true })
    .click();
  await page
    .getByLabel('New case name', { exact: true })
    .fill('Owned historical security finding');
  await page
    .getByRole('button', { name: 'Create case and add finding', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const link = page.getByRole('link', {
    name: 'Open investigation',
    exact: true,
  });
  const idCase = z
    .string()
    .regex(/^\/cases\/[a-f0-9]{24}$/)
    .parse(await link.getAttribute('href'))
    .split('/')
    .at(-1);
  await link.click();
  return z.string().parse(idCase);
}
