import { z } from 'zod';
import { expect, type Page } from '@playwright/test';

import type { Prepared } from './productFixture';

export async function createAndTestDetection(
  page: Page,
  baseURL: string,
  prepared: Prepared,
) {
  await page.goto(`${baseURL}/detections/new`);
  await page.getByLabel('Detection name').fill('Denied activity draft');
  await page
    .getByRole('combobox', { name: 'Saved search', exact: true })
    .click();
  await page.getByRole('option', { name: 'Owned security events' }).click();
  await page
    .getByRole('combobox', { name: 'Notification destination', exact: true })
    .click();
  await page
    .getByRole('option', { name: 'Owned browser receiver (generic)' })
    .click();
  const created = page.waitForResponse(
    response =>
      response.url().endsWith('/api/detections') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save disabled draft' }).click();
  const response = await created;
  expect(response.status()).toBe(200);
  const rule = z
    .object({
      data: z.object({
        _id: z.string(),
        version: z.literal(1),
        enabled: z.literal(false),
      }),
    })
    .parse(await response.json()).data;
  await expect(page).toHaveURL(new RegExp(`/detections/${rule._id}$`));
  await expect(
    page.getByRole('button', { name: 'Enable detection' }),
  ).toBeDisabled();
  await page.getByLabel('Detection name').fill('Tuned denied activity');
  const edited = page.waitForResponse(
    response =>
      response.url().endsWith(`/api/detections/${rule._id}`) &&
      response.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: 'Save disabled draft' }).click();
  expect((await edited).status()).toBe(200);
  await expect(page.getByText(/Version 2/)).toBeVisible();
  await page.getByLabel('Preview from (UTC)').fill(prepared.from);
  await page.getByLabel('Preview to (UTC)').fill(prepared.to);
  await page.getByRole('button', { name: 'Test detection' }).click();
  await expect(
    page.getByText('1 windows evaluated · 1 would fire'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Enable detection' }),
  ).toBeEnabled();
  const enabled = page.waitForResponse(response =>
    response.url().endsWith(`/api/detections/${rule._id}/enabled`),
  );
  await page.getByRole('button', { name: 'Enable detection' }).click();
  expect((await enabled).status()).toBe(200);
  await expect(
    page.getByRole('button', { name: 'Disable detection' }),
  ).toBeVisible();
  return rule._id;
}

export async function createFindingCase(
  page: Page,
  baseURL: string,
  ruleId: string,
) {
  await page.goto(`${baseURL}/detections/${ruleId}`);
  await page.getByRole('tab', { name: 'Findings and delivery' }).click();
  await expect(
    page.getByText('This check wrote a message about it', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/value 2/)).toBeVisible();
  await page.getByRole('button', { name: 'Investigate finding' }).click();
  await page.getByLabel('New case name').fill('Browser investigation');
  await page
    .getByRole('button', { name: 'Create case and add finding' })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const link = page.getByRole('link', { name: 'Open investigation' });
  const href = await link.getAttribute('href');
  const caseId = z
    .string()
    .regex(/^\/cases\/[a-f0-9]{24}$/)
    .parse(href)
    .split('/')
    .at(-1);
  const id = z.string().parse(caseId);
  await link.click();
  await expect(
    page.getByText('Tuned denied activity', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Rule version 3, as it was checked'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .getByLabel('Name', { exact: true })
    .fill('Reviewed browser investigation');
  await page
    .getByRole('textbox', { name: 'Summary' })
    .fill('Preserve original source, rule and immutable archive authority.');
  await page.getByRole('button', { name: 'Save investigation' }).click();
  await expect(
    page.getByText('Investigation saved', { exact: true }),
  ).toBeVisible();
  return id;
}

export async function attachArchiveThroughBrowser(
  page: Page,
  prepared: Prepared,
  manifestId: string,
) {
  await page.getByRole('button', { name: 'Add archive evidence' }).click();
  await page
    .getByRole('combobox', { name: 'Evidence source', exact: true })
    .click();
  await page
    .getByRole('option', { name: 'ClickSec logs', exact: true })
    .click();
  await page
    .getByRole('combobox', { name: 'Archive pipeline', exact: true })
    .click();
  await page
    .getByRole('option', {
      name: 'Investigation product pipeline',
      exact: true,
    })
    .click();
  await page
    .getByRole('combobox', { name: 'Pinned archive', exact: true })
    .click();
  await page.getByRole('option', { name: new RegExp(manifestId) }).click();
  await page
    .getByLabel('Event ID', { exact: true })
    .fill(prepared.archiveEventId);
  await page
    .getByLabel('Evidence note', { exact: true })
    .fill('Pinned original archive');
  await page.getByRole('button', { name: 'Attach archive evidence' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page
      .getByTestId('case-timeline')
      .getByText(/Privileged export browser proof/),
  ).toBeVisible();
  await page
    .getByRole('button', {
      name: /^Edit note: .*Privileged export browser proof/,
    })
    .click();
  await page
    .getByLabel('Evidence note', { exact: true })
    .fill('Reviewed original archive');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect
    .poll(async () => {
      const response = await page.request.get(
        new URL(page.url()).origin +
          new URL(page.url()).pathname.replace('/cases/', '/api/cases/'),
      );
      const body = z
        .object({
          data: z.object({
            evidence: z.array(
              z.object({ eventId: z.string(), note: z.string().nullish() }),
            ),
          }),
        })
        .parse(await response.json());
      return body.data.evidence.find(
        reference => reference.eventId === prepared.archiveEventId,
      )?.note;
    })
    .toBe('Reviewed original archive');
}

export async function expectUncertainDelivery(
  page: Page,
  baseURL: string,
  ruleId: string,
  evaluate: () => Promise<unknown>,
) {
  await evaluate();
  await page.goto(`${baseURL}/detections/${ruleId}`);
  await page.getByRole('tab', { name: 'Findings and delivery' }).click();
  await expect(page.getByText('Uncertain', { exact: true })).toBeVisible();
  await expect(page.getByText(/it is not sent again/)).toBeVisible();
  // It does not hold the alert.
  await expect(page.getByText('completed', { exact: true })).toBeVisible();
  await expect(
    page.getByText('needs reconciliation', { exact: true }),
  ).toHaveCount(0);
}

/** Resolve the pinned finding's real source/time/filter link in the browser. */
export async function verifyFindingSearch(page: Page, href: string) {
  const search = await page.context().newPage();
  const failures: number[] = [];
  search.on('response', response => {
    if (
      new URL(response.url()).pathname === '/api/clickhouse-proxy' &&
      response.status() >= 400
    )
      failures.push(response.status());
  });
  try {
    await search.goto(new URL(href, page.url()).href);
    const results = search.getByTestId('search-results-table');
    await expect(
      results.getByText('Failed login browser proof', { exact: true }),
    ).toBeVisible();
    await expect(
      results.getByText('Privileged export browser proof', { exact: true }),
    ).toBeVisible();
    await expect(
      results.getByText('Out of filter browser proof', { exact: true }),
    ).toHaveCount(0);
    // Keep diagnostics failing the journey while still exercising later
    // archive preservation and revocation assertions after rows are proven.
    expect.soft(failures).toEqual([]);
  } finally {
    await search.close();
  }
}
