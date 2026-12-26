import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Browser, expect, type Page } from '@playwright/test';

import { createInvestigationBrowserFixture } from '../investigation/productFixture';
import { registerOwner } from '../investigation/registerOwner';

import {
  type SecurityInvestigationCommand,
  securityPreparedSchema,
} from './securityInvestigationCommands';

export async function createSecurityInvestigation(browser: Browser) {
  const fixture = await createInvestigationBrowserFixture({
    runner: 'security-investigation',
    packagedApi: true,
  });
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const owner = await registerOwner(
      page,
      fixture.baseURL,
      'security-owner@example.test',
    );
    const created = await page.request.post(
      `${fixture.baseURL}/api/pipelines`,
      {
        data: {
          schemaVersion: 1,
          version: 1,
          name: 'Owned security investigation',
          enabled: true,
          target: { role: 'gateway' },
          sources: [{ name: 'sdk', kind: 'otlp' }],
          processors: [],
          routes: [{ from: 'sdk', to: 'hot' }],
          destinations: [
            {
              destinationId: randomUUID(),
              name: 'hot',
              kind: 'clickhouse',
              enabled: true,
              signals: ['logs', 'traces', 'metrics'],
            },
          ],
        },
      },
    );
    expect(created.status()).toBe(201);
    const pipelineId = z
      .object({ id: z.string() })
      .parse(await created.json()).id;
    const command = (input: SecurityInvestigationCommand) =>
      fixture.command(input);
    const prepared = securityPreparedSchema.parse(
      await command({
        action: 'security_prepare',
        teamId: owner.teamId,
        pipelineId,
      }),
    );
    const search = await page.request.post(
      `${fixture.baseURL}/api/saved-search`,
      {
        data: {
          name: 'Owned aliased security search',
          source: prepared.sourceId,
          select: prepared.select,
          where: "ServiceName = 'security-investigation'",
          whereLanguage: 'sql',
          tags: [],
          filters: prepared.filters,
        },
      },
    );
    expect(search.status()).toBe(200);
    const savedSearchId = z
      .object({ _id: z.string() })
      .parse(await search.json())._id;
    const destination = await page.request.post(
      `${fixture.baseURL}/api/webhooks`,
      {
        data: {
          name: 'Owned security receiver',
          service: 'generic',
          url: fixture.notificationUrl,
          body: JSON.stringify({
            state: '{{state}}',
            startTime: '{{startTime}}',
            endTime: '{{endTime}}',
            eventId: '{{eventId}}',
            title: '{{title}}',
            body: '{{body}}',
          }),
        },
      },
    );
    expect(destination.status()).toBe(200);
    const webhookId = z
      .object({ data: z.object({ _id: z.string() }) })
      .parse(await destination.json()).data._id;
    return {
      page,
      context,
      fixture: { ...fixture, command },
      prepared,
      savedSearchId,
      webhookId,
      ...owner,
      close: async () => {
        try {
          await context.close();
        } finally {
          await fixture.close();
        }
      },
    };
  } catch (error) {
    try {
      await context.close();
    } finally {
      await fixture.close();
    }
    throw error;
  }
}

export type SecurityInvestigation = Awaited<
  ReturnType<typeof createSecurityInvestigation>
>;

/** Foreign membership is explicit fixture setup, never a seeded session. */
export async function loginSecurityForeignOwner(
  proof: SecurityInvestigation,
  foreign: Page,
) {
  const identity = z
    .strictObject({
      userId: z.string().regex(/^[a-f0-9]{24}$/),
      teamId: z.string().regex(/^[a-f0-9]{24}$/),
      email: z.string().email(),
      password: z.string().min(1),
    })
    .parse(await proof.fixture.command({ action: 'security_foreign_owner' }));
  expect(identity.teamId).not.toBe(proof.teamId);
  const { baseURL } = proof.fixture;
  expect((await foreign.request.get(`${baseURL}/api/me`)).status()).toBe(401);
  // Preserve and exercise the actual single-team setup policy that caused the
  // previous timeout; changing registration is not part of this boundary test.
  expect(
    (
      await foreign.request.post(`${baseURL}/api/register/password`, {
        data: {
          email: identity.email,
          password: identity.password,
          confirmPassword: identity.password,
        },
      })
    ).status(),
  ).toBe(409);
  await foreign.goto(`${baseURL}/register`);
  await expect(foreign).toHaveURL(`${baseURL}/login`);
  await expect(
    foreign.getByLabel('Confirm Password', { exact: true }),
  ).toHaveCount(0);
  // An invalid password must not authenticate the separately provisioned user.
  expect(
    (
      await foreign.request.post(`${baseURL}/api/login/password`, {
        data: {
          email: identity.email,
          password: 'Wrong-owned-fixture-password!',
        },
        maxRedirects: 0,
      })
    ).status(),
  ).toBe(303);
  expect((await foreign.request.get(`${baseURL}/api/me`)).status()).toBe(401);
  await foreign.getByLabel('Email', { exact: true }).fill(identity.email);
  await foreign.getByLabel('Password', { exact: true }).fill(identity.password);
  const loggedIn = foreign.waitForResponse(
    response =>
      response.url().endsWith('/api/login/password') &&
      response.request().method() === 'POST',
  );
  await foreign.getByRole('button', { name: 'Login', exact: true }).click();
  expect((await loggedIn).status()).toBe(303);
  await foreign.waitForURL(url => url.pathname === '/search');
  const current = await foreign.request.get(`${baseURL}/api/me`);
  expect(current.status()).toBe(200);
  const member = z
    .object({
      id: z.literal(identity.userId),
      email: z.literal(identity.email),
      role: z.literal('owner'),
      team: z.object({ id: z.literal(identity.teamId) }),
    })
    .parse(await current.json());
  expect(member.team.id).not.toBe(proof.teamId);
  return member;
}

export async function joinSecurityAnalyst(
  proof: SecurityInvestigation,
  actor: Page,
) {
  const invitation = await proof.page.request.post(
    `${proof.fixture.baseURL}/api/team/invitation`,
    {
      data: { email: 'security-analyst@example.test', role: 'analyst' },
    },
  );
  expect(invitation.status()).toBe(200);
  await actor.goto(
    z.object({ url: z.string().url() }).parse(await invitation.json()).url,
  );
  await actor.getByLabel('Password', { exact: true }).fill(proof.password);
  await actor
    .getByRole('button', { name: 'Setup a password', exact: true })
    .click();
  await actor.waitForURL(url => !url.pathname.includes('/join-team'));
  return z
    .object({ id: z.string(), role: z.literal('analyst') })
    .parse(
      await (await actor.request.get(`${proof.fixture.baseURL}/api/me`)).json(),
    ).id;
}
