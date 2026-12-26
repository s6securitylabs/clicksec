import { z } from 'zod';
import { expect, test } from '@playwright/test';

import { createInvestigationBrowserFixture } from './productFixture';
import { prepareOwnedInvestigation } from './productSetup';
import {
  expectRetainedRetentionArchive,
  joinRetentionAdministrator,
} from './retentionActors';

const policySchema = z.object({
  version: z.number().int().positive(),
  holds: z.array(z.object({ id: z.string() })),
});
test('packaged archive expiry refuses a young original, respects a real hold and clears consent after a same-session role denial', async ({
  browser,
}) => {
  const fixture = await createInvestigationBrowserFixture({
    packagedApi: true,
  });
  const owner = await browser.newContext();
  const admin = await browser.newContext();
  for (const context of [owner, admin])
    await context.addInitScript(() =>
      localStorage.setItem('TanstackQueryDevtools.open', 'false'),
    );
  try {
    expect(fixture.apiMode).toBe('packaged');
    const page = await owner.newPage();
    const setup = await prepareOwnedInvestigation(page, fixture);
    await page.goto(`${fixture.baseURL}/team`);
    await page.getByRole('tab', { name: 'Storage', exact: true }).click();
    await page.getByLabel('Archive retention days', { exact: true }).fill('1');
    await page
      .getByLabel('Retention change reason')
      .fill('Review genuine original storage age');
    const saved = page.waitForResponse(
      response =>
        response.request().method() === 'PATCH' &&
        response.url().endsWith('/api/governance/storage-policy'),
    );
    await page
      .getByRole('button', { name: 'Save retention', exact: true })
      .click();
    expect((await saved).status()).toBe(200);
    await expect(
      page.getByRole('button', { name: 'Expire archive', exact: true }),
    ).toBeEnabled();
    await expect(page.getByText(/Storage age is checked/)).toBeVisible();
    await page
      .getByRole('button', { name: 'Expire archive', exact: true })
      .click();
    await expect(
      page.getByRole('button', { name: 'Confirm archive expiry' }),
    ).toBeDisabled();
    await page
      .getByLabel('Archive action reason')
      .fill('Review the one-day original cutoff');
    const refused = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/governance/archive-expiry-jobs'),
    );
    await page.getByRole('button', { name: 'Confirm archive expiry' }).click();
    expect((await refused).status()).toBe(409);
    await expect(
      page.getByRole('alert').filter({ hasText: 'retention age' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Expire archive', exact: true }),
    ).toBeDisabled();
    const jobs = await page.request.get(
      `${fixture.baseURL}/api/governance/archive-expiry-jobs`,
    );
    expect(jobs.status()).toBe(200);
    expect(
      z
        .object({ jobs: z.array(z.unknown()).length(0) })
        .parse(await jobs.json()).jobs,
    ).toHaveLength(0);
    await expectRetainedRetentionArchive(page, fixture.baseURL, setup);
    await page
      .getByRole('button', { name: 'Refresh archives and jobs' })
      .click();
    await page
      .getByLabel('New legal hold reason')
      .fill('Preserve original evidence during the expiry review');
    const held = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/governance/storage-policy/holds'),
    );
    await page
      .getByRole('button', { name: 'Create legal hold', exact: true })
      .click();
    expect((await held).status()).toBe(200);
    await expect(
      page.getByRole('button', { name: 'Expire archive', exact: true }),
    ).toBeDisabled();
    const protectedPolicy = policySchema.parse(
      await (
        await page.request.get(
          `${fixture.baseURL}/api/governance/storage-policy`,
        )
      ).json(),
    );
    expect(
      (
        await page.request.post(
          `${fixture.baseURL}/api/governance/archive-expiry-jobs`,
          {
            data: {
              pipelineId: setup.prepared.pipelineId,
              manifestId: setup.exported.manifestId,
              expectedVersion: protectedPolicy.version,
              reason: 'Held original must remain protected',
            },
          },
        )
      ).status(),
    ).toBe(409);
    await expectRetainedRetentionArchive(page, fixture.baseURL, setup);
    const hold = protectedPolicy.holds[0];
    expect(hold).toBeDefined();
    expect(
      (
        await page.request.post(
          `${fixture.baseURL}/api/governance/storage-policy/holds/${hold.id}/release`,
          {
            data: {
              expectedVersion: protectedPolicy.version,
              reason: 'Complete the protected expiry review',
            },
          },
        )
      ).status(),
    ).toBe(200);
    const adminPage = await admin.newPage();
    const adminId = await joinRetentionAdministrator(
      page,
      adminPage,
      setup,
      fixture.baseURL,
    );
    await adminPage.goto(`${fixture.baseURL}/team`);
    await adminPage.getByRole('tab', { name: 'Storage', exact: true }).click();
    await adminPage
      .getByRole('button', { name: 'Expire archive', exact: true })
      .click();
    await adminPage
      .getByLabel('Archive action reason')
      .fill('Review a current administrator request');
    expect(
      (
        await page.request.patch(
          `${fixture.baseURL}/api/team/member/${adminId}/role`,
          { data: { role: 'viewer' } },
        )
      ).status(),
    ).toBe(200);
    const denied = adminPage.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/governance/archive-expiry-jobs'),
    );
    await adminPage
      .getByRole('button', { name: 'Confirm archive expiry' })
      .click();
    expect((await denied).status()).toBe(403);
    await expect(adminPage.getByRole('dialog')).toHaveCount(0);
    await expect(
      adminPage.getByRole('button', { name: 'Expire archive', exact: true }),
    ).toHaveCount(0);
    await expect(
      adminPage.getByText(setup.exported.manifestId, { exact: true }),
    ).toHaveCount(0);
    expect(
      (
        await adminPage.request.get(
          `${fixture.baseURL}/api/governance/archive-expiry-candidates`,
        )
      ).status(),
    ).toBe(403);
    await expectRetainedRetentionArchive(page, fixture.baseURL, setup);
  } finally {
    await owner.close();
    await admin.close();
    await fixture.close();
  }
});
