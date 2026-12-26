import { z } from 'zod';
import { type APIRequestContext, expect, test } from '@playwright/test';

import { SecurityDetectionPage } from './SecurityDetectionPage';
import { createSecurityInvestigation } from './securityInvestigationFixture';

const idSchema = z.string().regex(/^[a-f0-9]{24}$/);
// Execution identities are composite strings, not Mongo ObjectIds.
const executionIdSchema = z.string().min(1);
const ruleSchema = z
  .object({
    _id: idSchema,
    name: z.string(),
    version: z.number().int().positive(),
    enabled: z.boolean(),
    state: z.string(),
    savedSearchId: idSchema,
    threshold: z.number(),
    channel: z.object({ type: z.literal('webhook'), webhookId: idSchema }),
    query: z
      .object({
        sourceId: idSchema,
        where: z.string(),
        whereLanguage: z.literal('sql'),
        select: z.string(),
        filters: z.array(
          z.object({ type: z.literal('sql'), condition: z.string() }),
        ),
      })
      .passthrough(),
  })
  .passthrough();
const findingSchema = z
  .object({
    _id: idSchema,
    state: z.string(),
    fired: z.boolean(),
    executionId: executionIdSchema,
    ruleVersion: z.number(),
    lastValues: z.array(z.object({ startTime: z.string(), count: z.number() })),
  })
  .passthrough();
const executionSchema = z
  .object({
    _id: executionIdSchema,
    status: z.string(),
    windowStart: z.string(),
    ruleVersion: z.number(),
  })
  .passthrough();
const deliverySchema = z
  .object({
    id: idSchema,
    kind: z.string(),
    channelName: z.string(),
    state: z.string(),
  })
  .passthrough();
const evaluationSchema = z.object({
  evaluatorMode: z.literal('packaged'),
  receipts: z.array(z.string().min(1)),
  notificationReceipts: z.array(
    z.object({ key: z.string().min(1), body: z.string().min(1) }),
  ),
});
const notificationPayloadSchema = z.object({
  state: z.enum(['ALERT', 'OK']),
  startTime: z.string().min(1),
  endTime: z.string().min(1),
  eventId: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
});

type PersistedDetection = Awaited<ReturnType<typeof readPersistedDetection>>;
type Evaluation = z.infer<typeof evaluationSchema>;

/** Read-only assertions; the owner authors and enables solely through the UI. */
async function readPersistedDetection(
  request: APIRequestContext,
  baseURL: string,
  id: string,
) {
  const read = async (suffix: string) => {
    const response = await request.get(
      `${baseURL}/api/detections/${id}${suffix}`,
    );
    expect(response.status()).toBe(200);
    return response.json();
  };
  const [rule, findings, executions, deliveries] = await Promise.all([
    read(''),
    read('/findings'),
    read('/executions'),
    read('/deliveries'),
  ]);
  return {
    rule: z.object({ data: ruleSchema }).parse(rule).data,
    findings: z.object({ data: z.array(findingSchema) }).parse(findings).data,
    executions: z.object({ data: z.array(executionSchema) }).parse(executions)
      .data,
    deliveries: z.object({ data: z.array(deliverySchema) }).parse(deliveries)
      .data,
  };
}

function assertReceiptKeys(evaluation: Evaluation, count: number) {
  expect(evaluation.receipts).toHaveLength(count);
  expect(evaluation.notificationReceipts).toHaveLength(count);
  expect(new Set(evaluation.receipts).size).toBe(count);
  expect(
    evaluation.notificationReceipts.map(receipt => receipt.key).sort(),
  ).toEqual([...evaluation.receipts].sort());
}

function assertTransition(
  persisted: PersistedDetection,
  evaluation: Evaluation,
  input: {
    state: 'ALERT' | 'OK';
    count: number;
    from: string;
    to: string;
  },
) {
  expect(persisted.rule.enabled).toBe(true);
  expect(persisted.rule.state).toBe(input.state);
  const matchingFindings = persisted.findings.filter(
    finding => finding.state === input.state,
  );
  expect(matchingFindings).toHaveLength(1);
  const finding = matchingFindings[0];
  expect(finding.fired).toBe(input.state === 'ALERT');
  expect(finding.ruleVersion).toBe(persisted.rule.version);
  expect(finding.lastValues).toHaveLength(1);
  expect(finding.lastValues[0].count).toBe(input.count);
  expect(Date.parse(finding.lastValues[0].startTime)).toBe(
    Date.parse(input.from),
  );
  const executions = persisted.executions.filter(
    execution => execution._id === finding.executionId,
  );
  expect(executions).toHaveLength(1);
  const execution = executions[0];
  // The persisted field is the scheduled evaluation boundary, not bucket start.
  expect(Date.parse(execution.windowStart)).toBe(Date.parse(input.to));
  expect(execution.ruleVersion).toBe(finding.ruleVersion);
  expect(execution.status).toBe('completed');
  const deliveries = persisted.deliveries.filter(
    ({ kind }) => kind === (input.state === 'ALERT' ? 'problem' : 'recovery'),
  );
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0].state).toBe('sent');
  // The receiver gets the id of the delivery as its key.
  const receipts = evaluation.notificationReceipts.filter(
    receipt => receipt.key === deliveries[0].id,
  );
  expect(receipts).toHaveLength(1);
  // This is the actual local receiver's raw request, not a synthesized receipt.
  const payload = notificationPayloadSchema.parse(JSON.parse(receipts[0].body));
  expect(payload.state).toBe(input.state);
  expect(Number(payload.startTime)).toBe(Date.parse(input.from));
  expect(Number(payload.endTime)).toBe(Date.parse(input.to));
  return { finding, execution, receipt: receipts[0], payload };
}

function assertUnchangedHistory(
  previous: PersistedDetection,
  replay: PersistedDetection,
  previousEvaluation: Evaluation,
  replayEvaluation: Evaluation,
) {
  expect(replay.findings).toEqual(previous.findings);
  expect(replay.executions).toEqual(previous.executions);
  expect(replay.deliveries).toEqual(previous.deliveries);
  expect(replay.rule.state).toBe(previous.rule.state);
  expect(replay.rule.version).toBe(previous.rule.version);
  expect(replayEvaluation).toEqual(previousEvaluation);
}

test(
  'owner-authored closed-window alert delivers once, recovers once, and survives reload',
  { tag: ['@full-stack', '@alerts'] },
  async ({ browser }, testInfo) => {
    const proof = await createSecurityInvestigation(browser);
    const detection = new SecurityDetectionPage(proof);
    const evidence: Record<string, unknown> = {};
    try {
      const { page, fixture, prepared, teamId, webhookId, savedSearchId } =
        proof;
      expect(fixture.apiMode).toBe('packaged');
      expect(fixture.evaluatorMode).toBe('packaged');
      evidence.runtime = {
        apiMode: fixture.apiMode,
        evaluatorMode: fixture.evaluatorMode,
      };
      const eventTime = new Date(Date.parse(prepared.to) - 1000).toISOString();
      expect(Date.parse(eventTime)).toBeGreaterThan(Date.parse(prepared.from));
      expect(Date.parse(eventTime)).toBeLessThan(Date.parse(prepared.to));
      // Real managed-writer append into the first prepared closed window. This
      // journey deliberately makes no claim of collector/OTLP ingestion.
      const appended = z
        .object({
          body: z.string().min(1),
          eventId: z.string().regex(/^[a-f0-9]{64}$/),
          observedAt: z.string().datetime(),
        })
        .parse(
          await fixture.command({
            action: 'security_append',
            teamId,
            eventTime,
          }),
        );
      expect(appended.observedAt).toBe(eventTime);
      expect(appended.body).not.toBe(prepared.hotBody);
      expect(appended.body).not.toBe(prepared.filteredBody);
      const literal = appended.body.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
      const authored = {
        name: 'Owned authored alert and recovery',
        predicate: `ServiceName = 'security-investigation' AND Body = '${literal}'`,
      };
      evidence.setup = {
        teamId,
        sourceId: prepared.sourceId,
        pipelineId: prepared.pipelineId,
        savedSearchId,
        webhookId,
        firstWindow: { from: prepared.from, to: prepared.to },
        recoveryWindow: { from: prepared.to, to: prepared.secondTo },
        eventTime,
        appended,
        authored,
      };
      const id = await detection.authorDisabledDraft(authored);
      evidence.ruleId = id;
      const read = () =>
        readPersistedDetection(page.request, fixture.baseURL, id);
      const evaluate = async (to: string) =>
        evaluationSchema.parse(
          await fixture.command({ action: 'security_evaluate', to }),
        );
      const draft = await read();
      evidence.draft = draft;
      expect(draft.rule).toEqual(
        expect.objectContaining({
          _id: id,
          name: authored.name,
          version: 1,
          enabled: false,
          savedSearchId,
          threshold: 1,
          channel: { type: 'webhook', webhookId },
        }),
      );
      expect(draft.rule.query).toEqual(
        expect.objectContaining({
          sourceId: prepared.sourceId,
          where: authored.predicate,
          whereLanguage: 'sql',
          select: prepared.select,
          filters: prepared.filters,
        }),
      );
      expect(draft.findings).toEqual([]);
      expect(draft.executions).toEqual([]);
      evidence.preview = await detection.preview(id);
      const previewed = await read();
      expect(previewed.rule.enabled).toBe(false);
      expect(previewed.findings).toEqual([]);
      expect(previewed.executions).toEqual([]);
      await detection.enable(id);

      const triggerEvaluation = await evaluate(prepared.to);
      const breach = await read();
      evidence.breach = { evaluation: triggerEvaluation, persisted: breach };
      assertReceiptKeys(triggerEvaluation, 1);
      expect(breach.findings).toHaveLength(1);
      expect(breach.executions).toHaveLength(1);
      const trigger = assertTransition(breach, triggerEvaluation, {
        state: 'ALERT',
        count: 1,
        from: prepared.from,
        to: prepared.to,
      });
      evidence.trigger = trigger;
      await detection.showFindings(id, 'ALERT');
      await detection.expectFinding('ALERT', 1);
      await detection.expectSentMessages(1);
      await detection.attachScreenshot(testInfo, 'breach');

      const triggerReplay = await evaluate(prepared.to);
      const breachReplay = await read();
      evidence.breachReplay = {
        evaluation: triggerReplay,
        persisted: breachReplay,
      };
      assertReceiptKeys(triggerReplay, 1);
      assertUnchangedHistory(
        breach,
        breachReplay,
        triggerEvaluation,
        triggerReplay,
      );

      // The appended body's exact predicate has no match in this next window.
      const recoveryEvaluation = await evaluate(prepared.secondTo);
      const recovered = await read();
      evidence.recovery = {
        evaluation: recoveryEvaluation,
        persisted: recovered,
      };
      assertReceiptKeys(recoveryEvaluation, 2);
      expect(recovered.findings).toHaveLength(2);
      expect(recovered.executions).toHaveLength(2);
      expect(
        recovered.findings.find(finding => finding._id === trigger.finding._id),
      ).toEqual(trigger.finding);
      const recovery = assertTransition(recovered, recoveryEvaluation, {
        state: 'OK',
        count: 0,
        from: prepared.to,
        to: prepared.secondTo,
      });
      evidence.recoveredTransition = recovery;
      expect(recovery.receipt.key).not.toBe(trigger.receipt.key);
      expect(recovery.payload.eventId).toBe(trigger.payload.eventId);
      await detection.showFindings(id, 'OK');
      await detection.expectFinding('ALERT', 1);
      await detection.expectFinding('OK', 0);
      await detection.expectSentMessages(2);
      await detection.attachScreenshot(testInfo, 'recovery');

      const recoveryReplay = await evaluate(prepared.secondTo);
      const recoveredReplay = await read();
      evidence.recoveryReplay = {
        evaluation: recoveryReplay,
        persisted: recoveredReplay,
      };
      assertReceiptKeys(recoveryReplay, 2);
      assertUnchangedHistory(
        recovered,
        recoveredReplay,
        recoveryEvaluation,
        recoveryReplay,
      );
      await detection.reloadAuthoredDefinition(authored);
      const reloaded = await read();
      evidence.reloaded = reloaded;
      expect(reloaded.rule.query).toEqual(draft.rule.query);
      expect(reloaded.rule.name).toBe(authored.name);
      expect(reloaded.rule.enabled).toBe(true);
      expect(reloaded.rule.state).toBe('OK');
      expect(reloaded.findings).toEqual(recovered.findings);
      expect(reloaded.executions).toEqual(recovered.executions);
      detection.expectNoPageErrors();
    } finally {
      try {
        await testInfo.attach('security-authored-alert-recovery-evidence', {
          body: Buffer.from(JSON.stringify(evidence, null, 2)),
          contentType: 'application/json',
        });
        await detection.attachPageErrors(testInfo);
      } finally {
        await proof.close();
      }
    }
  },
);
