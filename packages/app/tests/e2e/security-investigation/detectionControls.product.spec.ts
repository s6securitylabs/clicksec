import { z } from 'zod';
import { expect, test } from '@playwright/test';

import {
  authorSecurityDetection,
  previewSecurityDetection,
  testAndEnableSecurityDetection,
} from './securityDetectionJourney';
import { createSecurityInvestigation } from './securityInvestigationFixture';

test('a mute holds a message back, and a continuing problem is announced once', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  try {
    const { page, fixture, prepared } = proof;
    const id = await authorSecurityDetection(proof, {
      name: 'Controlled notifications',
      predicate: "ServiceName = 'security-investigation'",
    });
    await testAndEnableSecurityDetection(proof, id);
    await page
      .getByRole('tab', { name: 'Notification controls', exact: true })
      .click();
    await page
      .getByRole('button', { name: 'Mute notifications', exact: true })
      .click();
    await expect(page.getByText(/Muted until/)).toBeVisible();
    expect(
      z.object({ receipts: z.array(z.string()) }).parse(
        await fixture.command({
          action: 'security_evaluate',
          to: prepared.to,
        }),
      ).receipts,
    ).toHaveLength(0);
    await page
      .getByRole('button', { name: 'Remove mute', exact: true })
      .click();
    await expect(page.getByText(/Muted until/)).toHaveCount(0);
    expect(
      z.object({ receipts: z.array(z.string()) }).parse(
        await fixture.command({
          action: 'security_evaluate',
          to: prepared.secondTo,
        }),
      ).receipts,
    ).toHaveLength(1);
    await page.getByLabel('Suppression name').fill('Owned repeated group');
    await page
      .getByLabel('Suppression window (minutes)', { exact: true })
      .fill('2');
    await page
      .getByRole('button', { name: 'Create suppression', exact: true })
      .click();
    await expect(
      page.getByRole('button', { name: 'Disable suppression', exact: true }),
    ).toBeVisible();
    expect(
      z.object({ receipts: z.array(z.string()) }).parse(
        await fixture.command({
          action: 'security_evaluate',
          to: prepared.thirdTo,
        }),
      ).receipts,
    ).toHaveLength(1);
    expect(
      z.object({ receipts: z.array(z.string()) }).parse(
        await fixture.command({
          action: 'security_evaluate',
          to: prepared.fourthTo,
        }),
      ).receipts,
    ).toHaveLength(1);
    await page
      .getByRole('tab', { name: 'Findings and delivery', exact: true })
      .click();
    await expect(
      page.getByText('This check wrote a message about it', { exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByText('An earlier check wrote a message about it', {
        exact: true,
      }),
    ).toHaveCount(2);
    const findingResponse = await page.request.get(
      `${fixture.baseURL}/api/detections/${id}/findings`,
    );
    const findings = z
      .object({
        data: z.array(
          z.object({
            state: z.string(),
            fired: z.boolean().optional(),
            suppressed: z.boolean().optional(),
            lastValues: z.array(z.object({ count: z.number() })),
          }),
        ),
      })
      .parse(await findingResponse.json()).data;
    expect(findings).toHaveLength(4);
    expect(
      findings.every(
        value =>
          value.state === 'ALERT' && (value.lastValues.at(-1)?.count ?? 0) > 0,
      ),
    ).toBe(true);
    expect(findings.filter(value => value.fired)).toHaveLength(1);
    // The rule has nothing to hold back while the problem goes on.
    expect(findings.filter(value => value.suppressed)).toHaveLength(0);
  } finally {
    await proof.close();
  }
});

test('no matches, query failure and bounded overflow remain distinct through the actual editor and rollback', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  try {
    const { page, fixture, prepared } = proof;
    const id = await authorSecurityDetection(proof, {
      name: 'Explicit no matches',
      predicate:
        "ServiceName = 'security-investigation' AND Body = 'not-present'",
    });
    await previewSecurityDetection(proof, id);
    await expect(
      page.getByText('1 windows evaluated · 0 would fire', { exact: true }),
    ).toBeVisible();
    await page
      .getByLabel('First-stage predicate')
      .fill('missing_security_column = 1');
    await page
      .getByRole('button', { name: 'Save disabled draft', exact: true })
      .click();
    await expect(page.getByText(/Version 2/)).toBeVisible();
    await previewSecurityDetection(proof, id);
    await expect(
      page.getByText('Could not test detection', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('1 windows evaluated · 0 would fire', { exact: true }),
    ).toHaveCount(0);
    await page.getByRole('tab', { name: 'Versions', exact: true }).click();
    await page
      .getByRole('button', { name: 'Restore version 1', exact: true })
      .click();
    await expect(
      page.getByText('Version 3 · Rolled back to version 1', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Enable detection', exact: true }),
    ).toBeDisabled();
    const restored = z
      .object({
        data: z.object({
          version: z.literal(3),
          enabled: z.literal(false),
          query: z.object({ where: z.string() }),
        }),
      })
      .parse(
        await (
          await page.request.get(`${fixture.baseURL}/api/detections/${id}`)
        ).json(),
      );
    expect(restored.data.query.where).toContain("Body = 'not-present'");
    const overflowId = await authorSecurityDetection(proof, {
      name: 'Bounded overflow refusal',
      predicate: "ServiceName = 'security-investigation' AND Body = 'first'",
      correlation: {
        shape: 'ordered-pair.v1',
        withinMinutes: 5,
        entityExpression: "LogAttributes['user.id']",
        secondWhere:
          "ServiceName = 'security-investigation' AND Body = 'second'",
        secondWhereLanguage: 'sql',
      },
    });
    await fixture.command({
      action: 'security_overflow',
      teamId: proof.teamId,
      to: prepared.to,
    });
    await previewSecurityDetection(proof, overflowId);
    await expect(
      page.getByText('Could not test detection', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/0 would fire/)).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Enable detection', exact: true }),
    ).toBeDisabled();
  } finally {
    await proof.close();
  }
});
