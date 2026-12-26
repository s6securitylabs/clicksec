import { z } from 'zod';
import { expect, test } from '@playwright/test';

import { createInvestigationBrowserFixture } from './productFixture';
import { prepareOwnedInvestigation } from './productSetup';

const admittedJob = z.object({
  jobId: z.string().uuid(),
  version: z.number().int().positive(),
  status: z.enum(['queued', 'running', 'reconciliation-required', 'complete']),
  cutoffNanos: z.string().regex(/^[0-9]+$/),
});
const policyVersion = z.object({ version: z.number().int().positive() });
const verifiedStorage = z.object({
  status: z.literal('complete'),
  originalAttempt: z.string().uuid(),
  originalMutation: z.string().min(1),
  mutationCount: z.literal(8),
  auditAllowed: z.literal(true),
  intent: z.object({
    expectedVersion: z.number().int().positive(),
    reason: z.string(),
    auditReason: z.string(),
  }),
  fenceReleased: z.literal(true),
  rows: z
    .array(
      z.object({
        table: z.string(),
        expired: z.literal('0'),
        currentLate: z.literal('1'),
      }),
    )
    .length(8),
  steps: z
    .array(
      z.object({
        state: z.literal('complete'),
        previousAttempts: z.literal(0),
      }),
    )
    .length(8),
});

test('production retention respects holds and recovers a real API crash across all eight receipt cohorts', async ({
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
    const { me, prepared, exported } = setup;
    await fixture.command({ action: 'retention_seed', teamId: me.team.id });
    await page.goto(`${fixture.baseURL}/team`);
    await page.getByRole('tab', { name: 'Storage', exact: true }).click();
    await page.getByLabel('Hot retention days', { exact: true }).fill('1');
    await page
      .getByLabel('Retention change reason')
      .fill('Review all eight disposable receipt cohorts');
    const saved = page.waitForResponse(
      response =>
        response.request().method() === 'PATCH' &&
        response.url().endsWith('/api/governance/storage-policy'),
    );
    await page
      .getByRole('button', { name: 'Save retention', exact: true })
      .click();
    expect((await saved).status()).toBe(200);
    await page
      .getByLabel('New legal hold reason')
      .fill('Protect the original evidence during review');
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
      page.getByRole('button', { name: 'Run hot retention', exact: true }),
    ).toBeDisabled();
    const empty = await page.request.get(
      `${fixture.baseURL}/api/governance/retention-jobs`,
    );
    expect(empty.status()).toBe(200);
    expect(
      z
        .object({ jobs: z.array(z.unknown()).length(0) })
        .parse(await empty.json()).jobs,
    ).toHaveLength(0);
    await page
      .getByRole('button', { name: 'Release hold', exact: true })
      .click();
    await page
      .getByLabel('Hold release reason')
      .fill('Release the reviewed disposable hold');
    const released = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/release'),
    );
    await page
      .getByRole('button', { name: 'Confirm release', exact: true })
      .click();
    const release = await released;
    expect(release.status()).toBe(200);
    const reviewed = policyVersion.parse(await release.json());
    await expect(
      page.getByRole('button', { name: 'Run hot retention', exact: true }),
    ).toBeEnabled();
    await page
      .getByRole('button', { name: 'Run hot retention', exact: true })
      .click();
    await expect(page.getByRole('dialog')).toContainText(
      'received more than 1 days ago',
    );
    await expect(
      page.getByRole('button', { name: 'Confirm hot retention' }),
    ).toBeDisabled();
    const reason = 'Expire reviewed old receipts and preserve current arrivals';
    await page.getByLabel('Retention action reason').fill(reason);
    const created = page.waitForResponse(
      response =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/governance/retention-jobs'),
    );
    await page
      .getByRole('button', { name: 'Confirm hot retention', exact: true })
      .click();
    const response = await created;
    expect(response.status()).toBe(201);
    const job = admittedJob.parse(await response.json());
    const interrupted = z
      .object({
        signal: z.literal('SIGKILL'),
        attemptId: z.string().uuid(),
        mutationId: z.string().min(1),
      })
      .parse(
        await fixture.command({
          action: 'retention_crash',
          teamId: me.team.id,
          jobId: job.jobId,
        }),
      );
    await fixture.command({ action: 'retention_restart' });
    const proof = verifiedStorage.parse(
      await fixture.command({
        action: 'retention_verify',
        teamId: me.team.id,
        jobId: job.jobId,
      }),
    );
    expect(proof.originalAttempt).toBe(interrupted.attemptId);
    expect(proof.originalMutation).toBe(interrupted.mutationId);
    expect(proof.intent).toEqual({
      expectedVersion: reviewed.version,
      reason,
      auditReason: reason,
    });
    expect(proof.rows.map(row => row.table)).toEqual([
      'otel_logs',
      'otel_traces',
      'otel_metrics_gauge',
      'otel_metrics_sum',
      'otel_metrics_histogram',
      'otel_metrics_exponential_histogram',
      'otel_metrics_summary',
      'hyperdx_sessions',
    ]);
    await expect(
      page.getByText('8 of 8 tables complete. Retention: 1 days.'),
    ).toBeVisible();
    const receipts = page.getByRole('table', {
      name: 'Hot retention table receipts',
    });
    await expect(receipts.getByRole('row')).toHaveCount(9);
    await expect(
      receipts.getByRole('cell', { name: 'Complete', exact: true }),
    ).toHaveCount(8);
    await expect(
      page.getByText(job.cutoffNanos, { exact: true }),
    ).toBeVisible();
    const archive = await page.request.post(
      `${fixture.baseURL}/api/pipelines/${prepared.pipelineId}/lake/exports/${exported.manifestId}/query`,
      { data: { limit: 100 } },
    );
    expect(archive.status()).toBe(200);
    const original = z
      .object({
        status: z.literal('available'),
        manifestHash: z.literal(exported.manifestHash),
        rows: z.array(z.object({ event_id: z.string(), Body: z.string() })),
      })
      .parse(await archive.json());
    expect(
      original.rows.find(row => row.event_id === prepared.archiveEventId)?.Body,
    ).toBe('Privileged export browser proof');
    const invitation = await page.request.post(
      `${fixture.baseURL}/api/team/invitation`,
      { data: { email: 'retention-admin@example.test', role: 'operator' } },
    );
    expect(invitation.status()).toBe(200);
    const invitationUrl = z
      .object({ url: z.string().url() })
      .parse(await invitation.json()).url;
    const adminPage = await admin.newPage();
    await adminPage.goto(invitationUrl);
    await adminPage
      .getByLabel('Password', { exact: true })
      .fill(setup.password);
    await adminPage.getByRole('button', { name: 'Setup a password' }).click();
    await adminPage.waitForURL(url => !url.pathname.includes('/join-team'));
    const adminMe = z
      .object({ id: z.string(), role: z.literal('operator') })
      .parse(
        await (await adminPage.request.get(`${fixture.baseURL}/api/me`)).json(),
      );
    expect(
      (
        await page.request.patch(
          `${fixture.baseURL}/api/team/member/${adminMe.id}/role`,
          { data: { role: 'admin' } },
        )
      ).status(),
    ).toBe(200);
    await adminPage.goto(`${fixture.baseURL}/team`);
    await adminPage.getByRole('tab', { name: 'Storage', exact: true }).click();
    await expect(
      adminPage.getByText(job.cutoffNanos, { exact: true }),
    ).toBeVisible();
    expect(
      (
        await page.request.patch(
          `${fixture.baseURL}/api/team/member/${adminMe.id}/role`,
          { data: { role: 'viewer' } },
        )
      ).status(),
    ).toBe(200);
    expect(
      (
        await adminPage.request.get(
          `${fixture.baseURL}/api/governance/retention-jobs`,
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await adminPage.request.post(
          `${fixture.baseURL}/api/governance/retention-jobs`,
          {
            data: {
              expectedVersion: reviewed.version,
              reason: 'Revoked actor',
            },
          },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await adminPage.request.post(
          `${fixture.baseURL}/api/governance/retention-jobs/${job.jobId}/reconcile`,
          { data: { expectedVersion: job.version, reason: 'Revoked actor' } },
        )
      ).status(),
    ).toBe(403);
    await adminPage.reload();
    await expect(
      adminPage.getByRole('button', { name: 'Run hot retention', exact: true }),
    ).toHaveCount(0);
    expect(
      (
        await page.request.get(
          `${fixture.baseURL}/api/governance/retention-jobs/${job.jobId}`,
        )
      ).status(),
    ).toBe(200);
  } finally {
    await Promise.all([owner.close(), admin.close()]);
    await fixture.close();
  }
});
