import { z } from 'zod';
import { expect, test } from '@playwright/test';

import {
  attachSecurityFinding,
  authorSecurityDetection,
  previewSecurityDetection,
  testAndEnableSecurityDetection,
} from './securityDetectionJourney';
import {
  createSecurityInvestigation,
  loginSecurityForeignOwner,
} from './securityInvestigationFixture';

test('preview has no finding or delivery effects and repeating a closed window does not resend', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  try {
    const { page, fixture, prepared } = proof;
    const id = await authorSecurityDetection(proof, {
      name: 'Owned side-effect-free preview',
      predicate: "ServiceName = 'security-investigation' AND actor = 'alice'",
    });
    expect((await previewSecurityDetection(proof, id)).status()).toBe(200);
    for (const path of ['findings', 'executions']) {
      const result = z
        .object({ data: z.array(z.unknown()) })
        .parse(
          await (
            await page.request.get(
              `${fixture.baseURL}/api/detections/${id}/${path}`,
            )
          ).json(),
        );
      expect(result.data).toHaveLength(0);
    }
    expect(
      z.object({ receipts: z.array(z.string()) }).parse(
        await fixture.command({
          action: 'security_evaluate',
          to: prepared.to,
        }),
      ).receipts,
    ).toHaveLength(0);
    await testAndEnableSecurityDetection(proof, id);
    const first = z
      .object({ receipts: z.array(z.string()) })
      .parse(
        await fixture.command({ action: 'security_evaluate', to: prepared.to }),
      );
    expect(first.receipts).toHaveLength(1);
    expect(first.receipts[0]).not.toBe('missing');
    const repeated = z
      .object({ receipts: z.array(z.string()) })
      .parse(
        await fixture.command({ action: 'security_evaluate', to: prepared.to }),
      );
    expect(repeated.receipts).toEqual(first.receipts);
    const findings = z
      .object({
        data: z.array(
          z.object({ fired: z.boolean(), ruleVersion: z.number() }),
        ),
      })
      .parse(
        await (
          await page.request.get(
            `${fixture.baseURL}/api/detections/${id}/findings`,
          )
        ).json(),
      );
    expect(findings.data).toHaveLength(1);
    expect(findings.data[0]?.fired).toBe(true);
  } finally {
    await proof.close();
  }
});

test('foreign sessions cannot read historical findings or cases and stale edits cannot change the rule', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  const foreign = await browser.newContext();
  try {
    const { page, fixture, prepared } = proof;
    const id = await authorSecurityDetection(proof, {
      name: 'Owned tenancy and version fences',
      predicate: "ServiceName = 'security-investigation'",
    });
    const draft = z
      .object({ data: z.object({ version: z.number() }).passthrough() })
      .parse(
        await (
          await page.request.get(`${fixture.baseURL}/api/detections/${id}`)
        ).json(),
      ).data;
    await testAndEnableSecurityDetection(proof, id);
    expect(
      (
        await page.request.patch(`${fixture.baseURL}/api/detections/${id}`, {
          data: {
            ...draft,
            expectedVersion: draft.version,
            name: 'Stale rule rewrite',
          },
        })
      ).status(),
    ).toBe(409);
    await fixture.command({ action: 'security_evaluate', to: prepared.to });
    const caseId = await attachSecurityFinding(proof, id);
    const other = await foreign.newPage();
    await loginSecurityForeignOwner(proof, other);
    const ownedSources = await page.request.get(
      `${fixture.baseURL}/api/sources`,
    );
    expect(ownedSources.status()).toBe(200);
    expect(await ownedSources.text()).toContain(prepared.sourceId);
    for (const path of [
      `detections/${id}`,
      `detections/${id}/findings`,
      `cases/${caseId}`,
      `cases/${caseId}/export`,
    ]) {
      const response = await other.request.get(
        `${fixture.baseURL}/api/${path}`,
      );
      expect(response.status()).toBe(404);
      expect(await response.text()).not.toContain(prepared.hotEventId);
    }
    const otherSources = await other.request.get(
      `${fixture.baseURL}/api/sources`,
    );
    expect(otherSources.status()).toBe(200);
    expect(await otherSources.text()).not.toContain(prepared.sourceId);
    const catalog = await other.request.get(
      `${fixture.baseURL}/api/detections/catalog`,
    );
    expect(catalog.status()).toBe(200);
    expect(await catalog.text()).not.toContain(proof.savedSearchId);
    expect(
      (
        await other.request.post(`${fixture.baseURL}/api/detections`, {
          data: { ...draft, name: 'Foreign saved-search reference' },
        })
      ).status(),
    ).toBe(404);
    await other.goto(`${fixture.baseURL}/cases/${caseId}`);
    await expect(
      other
        .getByRole('alert')
        .getByText('Could not load this investigation', { exact: true }),
    ).toBeVisible();
    await expect(
      other.getByText('Owned historical security finding', { exact: true }),
    ).toHaveCount(0);
  } finally {
    try {
      await foreign.close();
    } finally {
      await proof.close();
    }
  }
});
