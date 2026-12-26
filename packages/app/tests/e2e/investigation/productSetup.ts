import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { expect, type Page } from '@playwright/test';

import {
  type createInvestigationBrowserFixture,
  investigationFilters,
  preparedSchema,
} from './productFixture';

export async function prepareOwnedInvestigation(
  ownerPage: Page,
  fixture: Awaited<ReturnType<typeof createInvestigationBrowserFixture>>,
) {
  const password = 'Owned-Investigation-Proof-20261006!';
  await ownerPage.goto(`${fixture.baseURL}/register`);
  await ownerPage
    .getByLabel('Email', { exact: true })
    .fill('owner-product@example.test');
  await ownerPage.getByLabel('Password', { exact: true }).fill(password);
  await ownerPage
    .getByLabel('Confirm Password', { exact: true })
    .fill(password);
  const registered = ownerPage.waitForResponse(response =>
    response.url().endsWith('/api/register/password'),
  );
  await ownerPage.getByRole('button', { name: /^(Create|Register)$/ }).click();
  expect((await registered).status()).toBe(200);
  const me = z
    .object({
      id: z.string(),
      role: z.literal('owner'),
      team: z.object({ id: z.string() }),
    })
    .parse(
      await (await ownerPage.request.get(`${fixture.baseURL}/api/me`)).json(),
    );
  const prepared = preparedSchema.parse(
    await fixture.command({ action: 'prepare', teamId: me.team.id }),
  );
  const savedResponse = await ownerPage.request.post(
    `${fixture.baseURL}/api/saved-search`,
    {
      data: {
        name: 'Owned security events',
        source: prepared.sourceId,
        select: 'Timestamp, Body',
        where: "ServiceName = 'investigation-product'",
        whereLanguage: 'sql',
        tags: [],
        filters: investigationFilters,
      },
    },
  );
  expect(savedResponse.status()).toBe(200);
  const savedId = z
    .object({ _id: z.string() })
    .parse(await savedResponse.json())._id;
  const destination = await ownerPage.request.post(
    `${fixture.baseURL}/api/webhooks`,
    {
      data: {
        name: 'Owned browser receiver',
        service: 'generic',
        url: fixture.notificationUrl,
      },
    },
  );
  expect(destination.status()).toBe(200);
  const webhookId = z
    .object({ data: z.object({ _id: z.string() }) })
    .parse(await destination.json()).data._id;
  const exportResponse = await ownerPage.request.post(
    `${fixture.baseURL}/api/pipelines/${prepared.pipelineId}/lake/exports`,
    {
      data: {
        expectedPipelineVersion: 1,
        idempotencyKey: randomUUID(),
        reason: 'Preserve original investigation evidence',
        deadline: new Date(Date.now() + 120000).toISOString(),
        archive: {
          signal: 'logs',
          table: 'otel_logs',
          start: prepared.from,
          end: prepared.to,
          rowLimit: 100,
          byteLimit: 4194304,
        },
      },
    },
  );
  expect(exportResponse.status()).toBe(201);
  const operationId = z
    .object({ id: z.string() })
    .parse(await exportResponse.json()).id;
  const exported = z
    .object({
      manifestId: z.string(),
      manifestHash: z.string(),
      originalBytes: z.string().regex(/^[0-9]+$/),
    })
    .parse(
      await fixture.command({
        action: 'export',
        teamId: me.team.id,
        pipelineId: prepared.pipelineId,
        operationId,
      }),
    );
  const invitation = await ownerPage.request.post(
    `${fixture.baseURL}/api/team/invitation`,
    { data: { email: 'analyst-product@example.test', role: 'analyst' } },
  );
  expect(invitation.status()).toBe(200);
  const invitationUrl = z
    .object({ url: z.string().url() })
    .parse(await invitation.json()).url;
  return {
    password,
    me,
    prepared,
    savedId,
    webhookId,
    exported,
    invitationUrl,
  };
}
