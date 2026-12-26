import { z } from 'zod';
import { expect, type Page, test } from '@playwright/test';

import { createGenuineArchiveBrowserFixture } from './genuineArchiveFixture';

const jobSchema = z.object({
  jobId: z.string().uuid(),
  version: z.number().int(),
  status: z.string(),
});
const setupSchema = z.object({
  credentials: z.object({ email: z.string(), password: z.string() }),
  teamId: z.string(),
  actorId: z.string(),
  pipelineId: z.string(),
  manifests: z
    .array(z.object({ manifestId: z.string().uuid(), table: z.string() }))
    .length(7),
});

async function expire(page: Page, manifestId: string) {
  const row = page.getByRole('row').filter({ hasText: manifestId });
  await expect(
    row.getByRole('button', { name: 'Expire archive', exact: true }),
  ).toBeEnabled();
  await row
    .getByRole('button', { name: 'Expire archive', exact: true })
    .click();
  await page
    .getByLabel('Archive action reason')
    .fill('Expire the reviewed genuinely aged original');
  const response = page.waitForResponse(
    value =>
      value.request().method() === 'POST' &&
      value.url().endsWith('/api/governance/archive-expiry-jobs'),
  );
  await page
    .getByRole('button', { name: 'Confirm archive expiry', exact: true })
    .click();
  const created = await response;
  expect(created.status()).toBe(201);
  return jobSchema.parse(await created.json());
}
async function status(page: Page, baseURL: string, jobId: string) {
  const response = await page.request.get(
    `${baseURL}/api/governance/archive-expiry-jobs/${jobId}`,
  );
  expect(response.status()).toBe(200);
  return jobSchema.parse(await response.json()).status;
}

test('genuinely aged original expiry survives a real lost DELETE acknowledgement, process crash and unavailable storage before reviewed reconciliation', async ({
  browser,
}) => {
  const fixture = await createGenuineArchiveBrowserFixture();
  const owner = await browser.newContext();
  await owner.addInitScript(() =>
    localStorage.setItem('TanstackQueryDevtools.open', 'false'),
  );
  try {
    expect(fixture.apiMode).toBe('packaged');
    const setup = setupSchema.parse(
      await fixture.command({ action: 'genuine_setup' }),
    );
    const page = await owner.newPage();
    await page.goto(`${fixture.baseURL}/login`);
    await page
      .getByLabel('Email', { exact: true })
      .fill(setup.credentials.email);
    await page
      .getByLabel('Password', { exact: true })
      .fill(setup.credentials.password);
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    await page.waitForURL(value => value.pathname !== '/login');
    const actor = await page.request.get(`${fixture.baseURL}/api/me`);
    expect(actor.status()).toBe(200);
    expect(
      z
        .object({
          id: z.string(),
          team: z.object({ id: z.string() }),
          role: z.string(),
        })
        .parse(await actor.json()),
    ).toMatchObject({
      id: setup.actorId,
      team: { id: setup.teamId },
      role: 'owner',
    });
    await page.goto(`${fixture.baseURL}/team`);
    await page.getByRole('tab', { name: 'Storage', exact: true }).click();
    await fixture.command({ action: 'genuine_arm' });
    const first = await expire(page, setup.manifests[0].manifestId);
    expect(
      await fixture.command({ action: 'genuine_crash', jobId: first.jobId }),
    ).toMatchObject({ signal: 'SIGKILL', submitted: true });
    await fixture.command({ action: 'genuine_restart_unavailable' });
    await expect
      .poll(() => status(page, fixture.baseURL, first.jobId), {
        timeout: 90000,
      })
      .toBe('reconciliation-required');
    expect(
      await fixture.command({
        action: 'genuine_verify_unresolved',
        jobId: first.jobId,
      }),
    ).toMatchObject({
      fenced: true,
      completedAudit: false,
      originalAbsent: true,
      currentPreserved: true,
    });
    await fixture.command({ action: 'genuine_restore_storage' });
    await page
      .getByRole('button', { name: 'Refresh archives and jobs', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Reconcile archive job', exact: true })
      .click();
    await page
      .getByLabel('Archive action reason')
      .fill('Reconcile the exact original after observing restored storage');
    const reconciled = page.waitForResponse(
      value =>
        value.request().method() === 'POST' &&
        value
          .url()
          .endsWith(
            `/api/governance/archive-expiry-jobs/${first.jobId}/reconcile`,
          ),
    );
    await page
      .getByRole('button', { name: 'Confirm reconciliation', exact: true })
      .click();
    expect((await reconciled).status()).toBe(200);
    await expect
      .poll(() => status(page, fixture.baseURL, first.jobId))
      .toBe('complete');
    for (const manifest of setup.manifests.slice(1)) {
      await page
        .getByRole('button', { name: 'Refresh archives and jobs', exact: true })
        .click();
      const job = await expire(page, manifest.manifestId);
      await expect
        .poll(() => status(page, fixture.baseURL, job.jobId))
        .toBe('complete');
    }
    expect(
      await fixture.command({ action: 'genuine_verify_complete' }),
    ).toMatchObject({
      originalVersionsAbsent: 7,
      currentVersionsPreserved: 7,
      auditedJobs: 7,
      duplicateMetricFamiliesVerified: 5,
      policyReleased: true,
      discardedDeleteAcks: 1,
      deleteAttempts: 7,
      maximumAttemptsPerOriginal: 1,
    });
    await fixture.command({ action: 'genuine_cleanup_verified' });
  } finally {
    try {
      await owner.close();
    } finally {
      await fixture.close();
    }
  }
});
