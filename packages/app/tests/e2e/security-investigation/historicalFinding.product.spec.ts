import { z } from 'zod';
import { expect, test } from '@playwright/test';

import {
  attachSecurityFinding,
  authorSecurityDetection,
  testAndEnableSecurityDetection,
} from './securityDetectionJourney';
import { createSecurityInvestigation } from './securityInvestigationFixture';

test('evaluated aliases and checked row time remain authoritative through a real finding pivot', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  try {
    const { page, fixture, prepared } = proof;
    const ruleId = await authorSecurityDetection(proof, {
      name: 'Pinned aliased finding',
      predicate: "ServiceName = 'security-investigation' AND actor = 'alice'",
    });
    await testAndEnableSecurityDetection(proof, ruleId);
    await fixture.command({ action: 'security_evaluate', to: prepared.to });
    const caseId = await attachSecurityFinding(proof, ruleId);
    const evidence = await page.request.post(
      `${fixture.baseURL}/api/cases/${caseId}/evidence`,
      {
        data: {
          sourceId: prepared.sourceId,
          eventId: prepared.hotEventId,
          observedAt: '2000-01-01T00:00:00.000Z',
          searchContext: {
            from: Date.parse(prepared.from),
            to: Date.parse(prepared.to),
            where: "ServiceName = 'security-investigation' AND actor = 'alice'",
            whereLanguage: 'sql',
            select: prepared.select,
            filters: JSON.stringify(prepared.filters),
          },
        },
      },
    );
    expect(evidence.status()).toBe(200);
    expect(
      (
        await page.request.post(
          `${fixture.baseURL}/api/cases/${caseId}/evidence`,
          {
            data: {
              sourceId: prepared.sourceId,
              eventId: prepared.hotEventId,
              observedAtAuthority: 'checked-row-v1',
            },
          },
        )
      ).status(),
    ).toBe(400);
    const definition = z
      .object({
        data: z
          .object({
            version: z.number(),
            query: z.object({ select: z.string() }).passthrough(),
          })
          .passthrough(),
      })
      .parse(
        await (
          await page.request.get(`${fixture.baseURL}/api/detections/${ruleId}`)
        ).json(),
      );
    const current = definition.data;
    expect(current.query.select).toBe(prepared.select);
    expect(
      (
        await page.request.patch(
          `${fixture.baseURL}/api/detections/${ruleId}`,
          {
            data: {
              ...current,
              expectedVersion: current.version,
              name: 'Mutable later rule',
              query: { ...current.query, select: 'Timestamp, Body' },
            },
          },
        )
      ).status(),
    ).toBe(200);
    await page.goto(`${fixture.baseURL}/cases/${caseId}`);
    const pivot = new URL(
      z
        .string()
        .parse(
          await page
            .getByRole('link', { name: 'Search these events' })
            .getAttribute('href'),
        ),
      fixture.baseURL,
    );
    expect(pivot.searchParams.get('select')).toBe(prepared.select);
    expect(pivot.searchParams.get('source')).toBe(prepared.sourceId);
    expect(pivot.searchParams.get('from')).toBe(
      String(Date.parse(prepared.from)),
    );
    expect(pivot.searchParams.get('to')).toBe(String(Date.parse(prepared.to)));
    expect(pivot.searchParams.get('filters')).toBe(
      JSON.stringify(prepared.filters),
    );
    const search = await proof.context.newPage();
    try {
      await search.goto(pivot.href);
      const results = search.getByTestId('search-results-table');
      await expect(
        results.getByText(prepared.hotBody, { exact: true }),
      ).toBeVisible();
      await expect(
        results.getByText(prepared.filteredBody, { exact: true }),
      ).toHaveCount(0);
      expect(new URL(search.url()).searchParams.get('select')).toBe(
        prepared.select,
      );
    } finally {
      await search.close();
    }
    const exported = z
      .object({
        data: z.object({
          entries: z.array(
            z.object({
              available: z.boolean(),
              eventId: z.string(),
              observedAt: z.string().nullable(),
            }),
          ),
          findings: z.array(
            z.object({
              name: z.string(),
              searchContext: z.object({ select: z.string() }),
            }),
          ),
        }),
      })
      .parse(
        await (
          await page.request.get(
            `${fixture.baseURL}/api/cases/${caseId}/export`,
          )
        ).json(),
      ).data;
    expect(
      exported.entries.find(entry => entry.eventId === prepared.hotEventId),
    ).toEqual(
      expect.objectContaining({
        available: true,
        observedAt: prepared.hotObservedAt,
      }),
    );
    expect(exported.findings[0]).toEqual(
      expect.objectContaining({
        name: 'Pinned aliased finding',
        searchContext: expect.objectContaining({ select: prepared.select }),
      }),
    );
  } finally {
    await proof.close();
  }
});
