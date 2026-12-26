import { z } from 'zod';
import { expect, test } from '@playwright/test';

import {
  attachSecurityFinding,
  authorSecurityDetection,
  testAndEnableSecurityDetection,
} from './securityDetectionJourney';
import { createSecurityInvestigation } from './securityInvestigationFixture';

for (const shape of ['ordered-pair.v1', 'same-entity-window.v1'] as const) {
  test(`${shape} preserves bounded lookback, both predicates and entity through historical investigation`, async ({
    browser,
  }) => {
    const proof = await createSecurityInvestigation(browser);
    try {
      const { page, fixture, prepared } = proof;
      const ruleId = await authorSecurityDetection(proof, {
        name: `Bounded ${shape}`,
        predicate: "ServiceName = 'security-investigation' AND Body = 'first'",
        correlation: {
          shape,
          withinMinutes: 5,
          entityExpression: "LogAttributes['user.id']",
          secondWhere:
            "ServiceName = 'security-investigation' AND Body = 'second'",
          secondWhereLanguage: 'sql',
        },
      });
      await testAndEnableSecurityDetection(proof, ruleId);
      await fixture.command({ action: 'security_evaluate', to: prepared.to });
      const caseId = await attachSecurityFinding(proof, ruleId, 'alice');
      await page.goto(`${fixture.baseURL}/cases/${caseId}`);
      await expect(
        page.getByText(/These queries do not reconstruct exact matched pairs/),
      ).toBeVisible();
      const candidates = [
        {
          name: 'Search first-stage candidates',
          body: 'first',
          excluded: 'second',
          from: Date.parse(prepared.from) - 5 * 60_000,
        },
        {
          name: 'Search second-stage candidates',
          body: 'second',
          excluded: 'first',
          from: Date.parse(prepared.from),
        },
      ];
      for (const candidate of candidates) {
        const pivot = new URL(
          z
            .string()
            .parse(
              await page
                .getByRole('link', { name: candidate.name, exact: true })
                .getAttribute('href'),
            ),
          fixture.baseURL,
        );
        expect(pivot.searchParams.get('from')).toBe(String(candidate.from));
        expect(pivot.searchParams.get('to')).toBe(
          String(Date.parse(prepared.to)),
        );
        expect(pivot.searchParams.get('source')).toBe(prepared.sourceId);
        expect(pivot.searchParams.get('where')).toContain(
          `Body = '${candidate.body}'`,
        );
        expect(pivot.searchParams.get('filters')).toBe(
          JSON.stringify([
            ...prepared.filters,
            {
              type: 'sql',
              condition: `toUnixTimestamp64Nano(Timestamp) < ${BigInt(Date.parse(prepared.to)) * 1000000n}`,
            },
            {
              type: 'sql',
              condition: "toString(LogAttributes['user.id']) = 'alice'",
            },
          ]),
        );
        const search = await proof.context.newPage();
        try {
          await search.goto(pivot.href);
          const rows = search.getByTestId('search-results-table');
          await expect(
            rows.getByText(candidate.body, { exact: true }),
          ).toBeVisible();
          await expect(
            rows.getByText(candidate.excluded, { exact: true }),
          ).toHaveCount(0);
          await expect(rows.getByText('bob', { exact: true })).toHaveCount(0);
          await expect(
            rows.getByText(prepared.filteredBody, { exact: true }),
          ).toHaveCount(0);
        } finally {
          await search.close();
        }
      }
      const response = await page.request.get(
        `${fixture.baseURL}/api/detections/${ruleId}/findings`,
      );
      expect(response.status()).toBe(200);
      const findings = z
        .object({
          data: z.array(
            z.object({
              group: z.string(),
              fired: z.boolean(),
              lastValues: z.array(z.object({ count: z.number() })),
            }),
          ),
        })
        .parse(await response.json()).data;
      const firing = findings
        .filter(finding => finding.fired)
        .map(finding => finding.group)
        .sort();
      expect(firing).toEqual(
        shape === 'ordered-pair.v1'
          ? ['entity:alice']
          : ['entity:alice', 'entity:bob', 'entity:carol'],
      );
      expect(
        findings
          .find(finding => finding.group === 'entity:alice')
          ?.lastValues.at(-1)?.count,
      ).toBe(1);
    } finally {
      await proof.close();
    }
  });
}
