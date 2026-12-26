import { z } from 'zod';
import { expect, type Page } from '@playwright/test';

import type { prepareOwnedInvestigation } from './productSetup';

type Setup = Awaited<ReturnType<typeof prepareOwnedInvestigation>>;

export async function joinRetentionAdministrator(
  owner: Page,
  admin: Page,
  setup: Setup,
  baseURL: string,
) {
  await admin.goto(setup.invitationUrl);
  await admin.getByLabel('Password', { exact: true }).fill(setup.password);
  await admin.getByRole('button', { name: 'Setup a password' }).click();
  await admin.waitForURL(url => !url.pathname.includes('/join-team'));
  const actor = z
    .object({ id: z.string(), role: z.literal('analyst') })
    .parse(await (await admin.request.get(`${baseURL}/api/me`)).json());
  expect(
    (
      await owner.request.patch(`${baseURL}/api/team/member/${actor.id}/role`, {
        data: { role: 'admin' },
      })
    ).status(),
  ).toBe(200);
  expect(
    z
      .object({ role: z.literal('admin') })
      .parse(await (await admin.request.get(`${baseURL}/api/me`)).json()).role,
  ).toBe('admin');
  return actor.id;
}

export async function revokeRetentionAdministrator(args: {
  owner: Page;
  admin: Page;
  baseURL: string;
  actorId: string;
  jobId: string;
  jobVersion: number;
}) {
  expect(
    (
      await args.owner.request.patch(
        `${args.baseURL}/api/team/member/${args.actorId}/role`,
        {
          data: { role: 'viewer' },
        },
      )
    ).status(),
  ).toBe(200);
  expect(
    (
      await args.admin.request.post(
        `${args.baseURL}/api/governance/retention-jobs/${args.jobId}/cancel`,
        {
          data: { expectedVersion: args.jobVersion, reason: 'Revoked actor' },
        },
      )
    ).status(),
  ).toBe(403);
  await args.admin.reload();
  await expect(
    args.admin.getByRole('button', { name: 'Run hot retention', exact: true }),
  ).toHaveCount(0);
}

export async function expectRetainedRetentionArchive(
  owner: Page,
  baseURL: string,
  setup: Setup,
) {
  const archive = await owner.request.post(
    `${baseURL}/api/pipelines/${setup.prepared.pipelineId}/lake/exports/${setup.exported.manifestId}/query`,
    {
      data: { limit: 100 },
    },
  );
  expect(archive.status()).toBe(200);
  const original = z
    .object({
      status: z.literal('available'),
      manifestHash: z.literal(setup.exported.manifestHash),
      rows: z.array(z.object({ event_id: z.string(), Body: z.string() })),
    })
    .parse(await archive.json());
  expect(
    original.rows.find(row => row.event_id === setup.prepared.archiveEventId)
      ?.Body,
  ).toBe('Privileged export browser proof');
}
