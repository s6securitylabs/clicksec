import { z } from 'zod';
import { expect, test } from '@playwright/test';

import { createInvestigationBrowserFixture } from './productFixture';
import { prepareOwnedInvestigation } from './productSetup';
import {
  expectRetainedRetentionArchive,
  joinRetentionAdministrator,
  revokeRetentionAdministrator,
} from './retentionActors';

const version = z.object({ version: z.number().int().positive() });
const jobIdentity = version.extend({ jobId: z.string().uuid() });
const interruptedJob = jobIdentity.extend({
  status: z.literal('reconciliation-required'),
  originalMutation: z.string().min(1),
});
const cancelledJob = jobIdentity.extend({
  status: z.literal('cancelled'),
  completedAt: z.string().datetime(),
  steps: z
    .array(z.object({ state: z.enum(['planned', 'submitted', 'complete']) }))
    .length(8),
});
const cancelledStorage = z.object({
  originalExpired: z.literal('0'),
  originalCurrentLate: z.literal('1'),
  replacementRows: z.literal('1'),
  replacementBody: z.literal('replacement retained'),
  originalMutation: z.string().min(1),
  mutationCount: z.literal(1),
  fenceReleased: z.literal(true),
  runAudit: z.object({
    outcome: z.literal('failed'),
    statusCode: z.literal(409),
  }),
  cancelAudit: z.object({
    outcome: z.literal('allowed'),
    statusCode: z.literal(200),
    reason: z.string(),
    actorId: z.string(),
    role: z.literal('admin'),
  }),
});

test('production cancellation keeps a moved pending original fenced and retains partial receipts after drainage', async ({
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
    const { me } = setup;
    const adminPage = await admin.newPage();
    const actorId = await joinRetentionAdministrator(
      page,
      adminPage,
      setup,
      fixture.baseURL,
    );
    await fixture.command({ action: 'retention_seed', teamId: me.team.id });
    await page.goto(`${fixture.baseURL}/team`);
    await page.getByRole('tab', { name: 'Storage', exact: true }).click();
    await page.getByLabel('Hot retention days', { exact: true }).fill('1');
    await page
      .getByLabel('Retention change reason')
      .fill('Review the disposable interrupted job');
    const policyResponse = page.waitForResponse(
      response =>
        response.request().method() === 'PATCH' &&
        response.url().endsWith('/api/governance/storage-policy'),
    );
    await page
      .getByRole('button', { name: 'Save retention', exact: true })
      .click();
    expect((await policyResponse).status()).toBe(200);
    await page
      .getByRole('button', { name: 'Run hot retention', exact: true })
      .click();
    await page
      .getByLabel('Retention action reason')
      .fill('Run expiry before the physical interruption');
    const admittedResponse = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/governance/retention-jobs'),
    );
    await page
      .getByRole('button', { name: 'Confirm hot retention', exact: true })
      .click();
    const admitted = await admittedResponse;
    expect(admitted.status()).toBe(201);
    const job = jobIdentity.parse(await admitted.json());
    const interrupted = interruptedJob.parse(
      await fixture.command({
        action: 'retention_interrupt',
        teamId: me.team.id,
        jobId: job.jobId,
      }),
    );
    expect(interrupted.jobId).toBe(job.jobId);
    await adminPage.goto(`${fixture.baseURL}/team`);
    await adminPage.getByRole('tab', { name: 'Storage', exact: true }).click();
    await expect(
      adminPage.getByRole('button', { name: 'Run hot retention', exact: true }),
    ).toBeDisabled();
    await adminPage
      .getByRole('button', { name: 'Cancel job', exact: true })
      .click();
    await expect(
      adminPage.getByRole('button', {
        name: 'Confirm cancellation',
        exact: true,
      }),
    ).toBeDisabled();
    await expect(adminPage.getByRole('dialog')).toContainText(
      'Data already removed stays removed',
    );
    await adminPage
      .getByLabel('Retention action reason')
      .fill('Keep the fence while the original is unfinished');
    const refusedResponse = adminPage.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response
          .url()
          .endsWith(`/api/governance/retention-jobs/${job.jobId}/cancel`),
    );
    await adminPage
      .getByRole('button', { name: 'Confirm cancellation', exact: true })
      .click();
    expect((await refusedResponse).status()).toBe(409);
    await expect(
      adminPage.getByText(
        /Cancellation is blocked while an original storage request/,
      ),
    ).toBeVisible();
    await expect(
      adminPage.getByRole('button', { name: 'Cancel job', exact: true }),
    ).toBeDisabled();
    const fencedResponse = await page.request.get(
      `${fixture.baseURL}/api/governance/storage-policy`,
    );
    expect(fencedResponse.status()).toBe(200);
    expect(
      z
        .object({ mutation: z.object({ id: z.literal(job.jobId) }) })
        .parse(await fencedResponse.json()).mutation.id,
    ).toBe(job.jobId);
    await fixture.command({
      action: 'retention_drain',
      teamId: me.team.id,
      jobId: job.jobId,
    });
    await adminPage
      .getByRole('button', { name: 'Refresh jobs', exact: true })
      .click();
    await expect(
      adminPage.getByRole('button', { name: 'Cancel job', exact: true }),
    ).toBeEnabled();
    await adminPage
      .getByRole('button', { name: 'Cancel job', exact: true })
      .click();
    const reason = 'Cancel after the exact original request drains';
    await adminPage.getByLabel('Retention action reason').fill(reason);
    const cancelledResponse = adminPage.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response
          .url()
          .endsWith(`/api/governance/retention-jobs/${job.jobId}/cancel`),
    );
    await adminPage
      .getByRole('button', { name: 'Confirm cancellation', exact: true })
      .click();
    const response = await cancelledResponse;
    expect(response.status()).toBe(200);
    const raw: unknown = await response.json();
    expect(JSON.stringify(raw)).not.toMatch(
      /authority|attemptId|workerId|database|query/,
    );
    const cancelled = cancelledJob.parse(raw);
    expect(cancelled.version).toBe(interrupted.version + 1);
    expect(cancelled.steps.map(step => step.state)).toEqual([
      'submitted',
      ...Array(7).fill('planned'),
    ]);
    await expect(
      adminPage.getByText('Cancelled', { exact: true }),
    ).toBeVisible();
    await expect(
      adminPage.getByText('0 of 8 tables complete. Retention: 1 days.'),
    ).toBeVisible();
    await expect(
      adminPage.getByRole('button', { name: 'Cancel job', exact: true }),
    ).toHaveCount(0);
    await expect(
      adminPage.getByRole('button', { name: 'Run hot retention', exact: true }),
    ).toBeEnabled();
    const proof = cancelledStorage.parse(
      await fixture.command({
        action: 'retention_cancel_verify',
        teamId: me.team.id,
        jobId: job.jobId,
      }),
    );
    expect(proof.originalMutation).toBe(interrupted.originalMutation);
    expect(proof.cancelAudit).toMatchObject({ reason, actorId, role: 'admin' });
    await expectRetainedRetentionArchive(page, fixture.baseURL, setup);
    await revokeRetentionAdministrator({
      owner: page,
      admin: adminPage,
      baseURL: fixture.baseURL,
      actorId,
      jobId: job.jobId,
      jobVersion: cancelled.version,
    });
  } finally {
    try {
      await Promise.all([owner.close(), admin.close()]);
    } finally {
      await fixture.close();
    }
  }
});
