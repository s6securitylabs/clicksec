import { z } from 'zod';
import { expect, test } from '@playwright/test';

import {
  attachArchiveThroughBrowser,
  createAndTestDetection,
  createFindingCase,
  expectUncertainDelivery,
  verifyFindingSearch,
} from './operatorJourney';
import {
  createInvestigationBrowserFixture,
  investigationFilters,
} from './productFixture';
import { prepareOwnedInvestigation } from './productSetup';
import { verifyUsageDenied, verifyUsageThroughBrowser } from './usageJourney';

test('managed analyst investigates real findings and pinned archives across source deletion and access revocation', async ({
  browser,
}) => {
  test.setTimeout(600000);
  const fixture = await createInvestigationBrowserFixture();
  const owner = await browser.newContext();
  const analyst = await browser.newContext();
  for (const context of [owner, analyst])
    await context.addInitScript(() =>
      localStorage.setItem('TanstackQueryDevtools.open', 'false'),
    );
  try {
    const ownerPage = await owner.newPage();
    const {
      password,
      me,
      prepared,
      savedId,
      webhookId,
      exported,
      invitationUrl,
    } = await prepareOwnedInvestigation(ownerPage, fixture);
    const page = await analyst.newPage();
    await page.goto(invitationUrl);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Setup a password' }).click();
    await page.waitForURL(url => !url.pathname.includes('/join-team'));
    const analystMe = z
      .object({ id: z.string(), role: z.literal('analyst') })
      .parse(
        await (await page.request.get(`${fixture.baseURL}/api/me`)).json(),
      );
    await verifyUsageDenied(page, fixture.baseURL);
    expect(
      (await page.request.get(`${fixture.baseURL}/api/webhooks`)).status(),
    ).toBe(403);
    const catalog = await page.request.get(
      `${fixture.baseURL}/api/detections/catalog`,
    );
    expect(catalog.status()).toBe(200);
    expect(await catalog.text()).not.toContain(fixture.notificationUrl);
    const archiveRead = await page.request.post(
      `${fixture.baseURL}/api/pipelines/${prepared.pipelineId}/lake/exports/${exported.manifestId}/query`,
      { data: { limit: 100 } },
    );
    expect(archiveRead.status()).toBe(200);
    const archiveRows = z
      .object({
        status: z.literal('available'),
        manifestHash: z.literal(exported.manifestHash),
        rows: z.array(z.object({ event_id: z.string(), Body: z.string() })),
      })
      .parse(await archiveRead.json());
    expect(
      archiveRows.rows.find(row => row.event_id === prepared.archiveEventId)
        ?.Body,
    ).toBe('Privileged export browser proof');
    const ruleId = await createAndTestDetection(
      page,
      fixture.baseURL,
      prepared,
    );
    const evaluated = z
      .object({ receipts: z.array(z.string()) })
      .parse(await fixture.command({ action: 'evaluate', to: prepared.to }));
    expect(evaluated.receipts).toHaveLength(1);
    expect(evaluated.receipts[0]).toMatch(/^[a-f0-9]{24}$/);
    const caseId = await createFindingCase(page, fixture.baseURL, ruleId);
    const hot = await page.request.post(
      `${fixture.baseURL}/api/cases/${caseId}/evidence`,
      {
        data: {
          sourceId: prepared.sourceId,
          eventId: prepared.hotEventId,
          note: 'Checked hot event',
          searchContext: {
            from: Date.parse(prepared.from),
            to: Date.parse(prepared.to),
            where: "ServiceName = 'investigation-product'",
            whereLanguage: 'sql',
            filters: JSON.stringify(investigationFilters),
          },
        },
      },
    );
    expect(hot.status()).toBe(200);
    await page.reload();
    await attachArchiveThroughBrowser(page, prepared, exported.manifestId);
    const pivot = page.getByRole('link', { name: 'Search these events' });
    const pivotUrl = new URL(
      z.string().parse(await pivot.getAttribute('href')),
      fixture.baseURL,
    );
    expect(pivotUrl.searchParams.get('source')).toBe(prepared.sourceId);
    expect(pivotUrl.searchParams.get('from')).toBe(
      String(Date.parse(prepared.from)),
    );
    expect(pivotUrl.searchParams.get('to')).toBe(
      String(Date.parse(prepared.to)),
    );
    expect(pivotUrl.searchParams.get('filters')).toBe(
      JSON.stringify(investigationFilters),
    );
    expect(pivotUrl.searchParams.get('where')).toBe(
      "ServiceName = 'investigation-product'",
    );
    await verifyFindingSearch(page, pivotUrl.href);
    const currentRule = z
      .object({ data: z.object({ version: z.literal(3) }) })
      .parse(
        await (
          await page.request.get(`${fixture.baseURL}/api/detections/${ruleId}`)
        ).json(),
      );
    const definition = {
      name: 'Changed after finding',
      source: 'saved_search',
      savedSearchId: savedId,
      interval: '1m',
      threshold: 0,
      thresholdType: 'above',
      channel: { type: 'webhook', webhookId },
      query: {
        sourceId: prepared.sourceId,
        where: "ServiceName = 'investigation-product'",
        whereLanguage: 'sql',
        select: 'Timestamp, Body',
        filters: [],
      },
    };
    expect(
      (
        await page.request.patch(
          `${fixture.baseURL}/api/detections/${ruleId}`,
          {
            data: { ...definition, expectedVersion: currentRule.data.version },
          },
        )
      ).status(),
    ).toBe(200);
    await fixture.command({ action: 'delivery', mode: 'lose_ack' });
    const uncertain = await page.request.post(
      `${fixture.baseURL}/api/detections`,
      { data: { ...definition, name: 'Uncertain delivery' } },
    );
    expect(uncertain.status()).toBe(200);
    const uncertainId = z
      .object({ data: z.object({ _id: z.string() }) })
      .parse(await uncertain.json()).data._id;
    expect(
      (
        await page.request.post(
          `${fixture.baseURL}/api/detections/${uncertainId}/enabled`,
          { data: { expectedVersion: 1, enabled: true } },
        )
      ).status(),
    ).toBe(200);
    await expectUncertainDelivery(page, fixture.baseURL, uncertainId, () =>
      fixture.command({ action: 'evaluate', to: prepared.to }),
    );
    const receiptsAfterRepeat = z
      .object({ receipts: z.array(z.string()) })
      .parse(await fixture.command({ action: 'evaluate', to: prepared.to }));
    expect(receiptsAfterRepeat.receipts).toHaveLength(2);
    await verifyUsageThroughBrowser(
      ownerPage,
      fixture.baseURL,
      exported.originalBytes,
    );
    expect(
      (
        await ownerPage.request.delete(
          `${fixture.baseURL}/api/sources/${prepared.sourceId}`,
        )
      ).status(),
    ).toBe(200);
    await fixture.command({ action: 'truncate', teamId: me.team.id });
    await page.goto(`${fixture.baseURL}/cases/${caseId}`);
    await expect(
      page.getByText('Tuned denied activity', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Rule version 3, as it was checked'),
    ).toBeVisible();
    await expect(
      page
        .getByTestId('case-timeline')
        .getByText(/Privileged export browser proof/),
    ).toBeVisible();
    await expect(page.getByText(/events could not be loaded/)).toBeVisible();
    const evidence = await page.request.get(
      `${fixture.baseURL}/api/cases/${caseId}/export`,
    );
    expect(evidence.status()).toBe(200);
    const exportBody = await evidence.text();
    expect(exportBody).toContain('Privileged export browser proof');
    expect(exportBody).toContain(exported.manifestHash);
    expect(exportBody).toContain('Tuned denied activity');
    expect(exportBody).not.toContain('Changed after finding');
    expect(
      (
        await ownerPage.request.patch(
          `${fixture.baseURL}/api/team/member/${analystMe.id}/role`,
          { data: { role: 'viewer' } },
        )
      ).status(),
    ).toBe(200);
    await page.reload();
    await verifyUsageDenied(page, fixture.baseURL);
    await expect(
      page.getByRole('button', { name: 'Edit', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('link', { name: 'Export evidence' }),
    ).toHaveCount(0);
    expect(
      (
        await page.request.patch(`${fixture.baseURL}/api/cases/${caseId}`, {
          data: { name: 'Viewer mutation' },
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.get(`${fixture.baseURL}/api/cases/${caseId}/export`)
      ).status(),
    ).toBe(403);
    expect(
      (
        await page.request.post(
          `${fixture.baseURL}/api/detections/${uncertainId}/executions/unknown/reconcile`,
          {
            data: {
              expectedVersion: 1,
              action: 'confirm_delivered',
              reason: 'Viewer attempt',
            },
          },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await ownerPage.request.delete(
          `${fixture.baseURL}/api/team/member/${analystMe.id}`,
        )
      ).status(),
    ).toBe(200);
    expect(
      (
        await page.request.get(`${fixture.baseURL}/api/cases/${caseId}`)
      ).status(),
    ).toBe(401);
    expect(
      (
        await ownerPage.request.get(
          `${fixture.baseURL}/api/cases/${caseId}/export`,
        )
      ).status(),
    ).toBe(200);
  } finally {
    await Promise.allSettled([analyst.close(), owner.close()]);
    await fixture.close();
  }
});
