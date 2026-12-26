import { z } from 'zod';
import { expect, test } from '@playwright/test';

import {
  attachSecurityFinding,
  authorSecurityDetection,
  testAndEnableSecurityDetection,
} from './securityDetectionJourney';
import {
  createSecurityInvestigation,
  joinSecurityAnalyst,
} from './securityInvestigationFixture';

test('an existing analyst session immediately loses mutation and export access after role revocation', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  const actorContext = await browser.newContext();
  try {
    const { page: owner, fixture, prepared } = proof;
    const ruleId = await authorSecurityDetection(proof, {
      name: 'Current role authority',
      predicate: "ServiceName = 'security-investigation'",
    });
    await testAndEnableSecurityDetection(proof, ruleId);
    await fixture.command({ action: 'security_evaluate', to: prepared.to });
    const caseId = await attachSecurityFinding(proof, ruleId);
    const actor = await actorContext.newPage();
    const actorId = await joinSecurityAnalyst(proof, actor);
    await actor.goto(`${fixture.baseURL}/detections/${ruleId}`);
    await expect(
      actor.getByRole('button', { name: 'Save disabled draft', exact: true }),
    ).toBeVisible();
    expect(
      (
        await actor.request.post(
          `${fixture.baseURL}/api/cases/${caseId}/evidence`,
          {
            data: { sourceId: prepared.sourceId, eventId: prepared.hotEventId },
          },
        )
      ).status(),
    ).toBe(200);
    expect(
      (
        await actor.request.get(`${fixture.baseURL}/api/cases/${caseId}/export`)
      ).status(),
    ).toBe(200);
    await actor.goto(`${fixture.baseURL}/cases/${caseId}`);
    await expect(
      actor.getByRole('button', { name: 'Edit', exact: true }),
    ).toBeVisible();
    await expect(
      actor.getByRole('link', { name: 'Export evidence', exact: true }),
    ).toBeVisible();
    await actor.goto(`${fixture.baseURL}/detections/${ruleId}`);
    const current = z
      .object({ data: z.object({ version: z.number() }).passthrough() })
      .parse(
        await (
          await actor.request.get(`${fixture.baseURL}/api/detections/${ruleId}`)
        ).json(),
      ).data;
    expect(
      (
        await owner.request.patch(
          `${fixture.baseURL}/api/team/member/${actorId}/role`,
          {
            data: { role: 'viewer' },
          },
        )
      ).status(),
    ).toBe(200);
    expect(
      (
        await actor.request.patch(
          `${fixture.baseURL}/api/detections/${ruleId}`,
          {
            data: {
              ...current,
              expectedVersion: current.version,
              name: 'Revoked mutation',
            },
          },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await actor.request.post(
          `${fixture.baseURL}/api/detections/${ruleId}/mute`,
          {
            data: {
              expectedVersion: current.version,
              until: new Date(Date.now() + 60000).toISOString(),
            },
          },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await actor.request.post(
          `${fixture.baseURL}/api/cases/${caseId}/evidence`,
          {
            data: { sourceId: prepared.sourceId, eventId: prepared.hotEventId },
          },
        )
      ).status(),
    ).toBe(403);
    expect(
      (
        await actor.request.get(`${fixture.baseURL}/api/cases/${caseId}/export`)
      ).status(),
    ).toBe(403);
    await actor.reload();
    await expect(
      actor.getByRole('button', { name: 'Save disabled draft', exact: true }),
    ).toHaveCount(0);
    await expect(
      actor.getByRole('button', { name: 'Disable detection', exact: true }),
    ).toHaveCount(0);
    await actor.goto(`${fixture.baseURL}/cases/${caseId}`);
    await expect(
      actor.getByRole('button', { name: 'Edit', exact: true }),
    ).toHaveCount(0);
    await expect(
      actor.getByRole('link', { name: 'Export evidence', exact: true }),
    ).toHaveCount(0);
    const retained = z
      .object({
        data: z.object({
          version: z.literal(current.version),
          name: z.literal('Current role authority'),
        }),
      })
      .parse(
        await (
          await owner.request.get(`${fixture.baseURL}/api/detections/${ruleId}`)
        ).json(),
      );
    expect(retained.data.name).toBe('Current role authority');
  } finally {
    try {
      await actorContext.close();
    } finally {
      await proof.close();
    }
  }
});
