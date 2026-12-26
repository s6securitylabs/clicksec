import assert from 'node:assert/strict';

export const integratedSearchDefinition = ({ source, select, predicate }) => ({
  name: 'Owned aliased security search',
  source,
  select,
  where: predicate,
  whereLanguage: 'sql',
  tags: [],
  filters: [],
});

// Preparation creates the actual owning producer payload, but does not send it.
export function createIntegratedProducer({
  events,
  create,
  accepted,
  search,
  waitFor,
}) {
  const held = new Map();
  const prepare = (id, timestamp) => {
    assert.match(id, /^ui-[a-z0-9-]+$/u);
    assert.ok(
      !events.has(id),
      'Every evolving write must have a new producer ID',
    );
    const preparedAt = new Date().toISOString();
    const value = create(
      id,
      timestamp ?? String(BigInt(Date.now()) * 1_000_000n + 123n),
    );
    const metadata = {
      id,
      body: value.body,
      timestamp: value.time,
      payloadSha256: value.payloadSha256,
      preparedAt,
    };
    held.set(id, { metadata, payload: JSON.stringify(value.payload) });
    return { ...metadata };
  };
  const deliver = async id => {
    const pending = held.get(id);
    assert.ok(pending, 'Only an undelivered prepared event can be sent');
    const value = events.get(id);
    assert.equal(
      JSON.stringify(value.payload),
      pending.payload,
      'Held payload must remain original',
    );
    assert.equal(value.time, pending.metadata.timestamp);
    assert.equal(value.payloadSha256, pending.metadata.payloadSha256);
    held.delete(id); // Reserve before awaiting: concurrent or repeated delivery fails closed.
    const attempt = await accepted(id);
    assert.equal(attempt.outcome, 'accepted', 'Genuine collector ACK required');
    assert.equal(JSON.stringify(attempt.payload), pending.payload);
    assert.equal(attempt.time, pending.metadata.timestamp);
    assert.equal(attempt.body, pending.metadata.body);
    assert.equal(attempt.payloadSha256, pending.metadata.payloadSha256);
    await waitFor(
      async () =>
        (await search()).data.some(
          row =>
            row.event_id === id &&
            row.body === attempt.body &&
            row.event_ns === attempt.time,
        ),
      `Actual collector event ${id} is queryable`,
    );
    return { ...pending.metadata, deliveredAt: attempt.attemptedAt };
  };
  return {
    prepare,
    deliver,
    produce: async (id, timestamp) => {
      prepare(id, timestamp);
      return deliver(id);
    },
  };
}

// Join browser observations, real producer ACKs, physical rows and receiver requests.
export function verifyIntegratedJourney({ journey, attempts, rows, receipts }) {
  assert.equal(journey.status, 'passed');
  const browser = journey.browser;
  assert.equal(browser.status, 'passed');
  assert.equal(browser.sourceId, journey.sourceId);
  assert.equal(browser.dashboardId, journey.dashboardId);
  assert.equal(browser.detectionId, journey.detectionId);
  const dashboard = browser.dashboard.persisted;
  assert.equal(dashboard.id, journey.dashboardId);
  assert.equal(dashboard.tiles.length, 1);
  assert.equal(dashboard.tiles[0].config.source, journey.sourceId);
  const search = browser.search;
  const prepared = search.preparedOffline;
  const window = search.fixedWindow;
  assert.ok(Number.isInteger(window.from) && Number.isInteger(window.to));
  assert.equal(window.from % 1000, 0);
  assert.equal(window.to % 1000, 0);
  assert.ok(BigInt(prepared.timestamp) > BigInt(window.from) * 1_000_000n);
  assert.ok(BigInt(prepared.timestamp) < BigInt(window.to) * 1_000_000n);
  for (const key of ['id', 'body', 'timestamp', 'payloadSha256', 'preparedAt'])
    assert.equal(search.offline[key], prepared[key]);
  const offlineAttempt = attempts.find(attempt => attempt.id === prepared.id);
  assert.ok(offlineAttempt);
  assert.equal(offlineAttempt.payloadSha256, prepared.payloadSha256);
  assert.ok(Date.parse(prepared.preparedAt) < window.to);
  assert.ok(window.to < Date.parse(search.offlineAt));
  assert.ok(
    Date.parse(search.offlineAt) <= Date.parse(offlineAttempt.attemptedAt),
  );
  assert.ok(
    Date.parse(offlineAttempt.attemptedAt) <=
      Date.parse(offlineAttempt.completedAt),
  );
  assert.ok(
    Date.parse(offlineAttempt.completedAt) <= Date.parse(search.reconnectedAt),
  );
  const events = [
    browser.search.offline,
    browser.search.live,
    browser.dashboard.manual,
    browser.dashboard.live,
    ...browser.alert.prepared.events,
  ];
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  for (const event of events) {
    const offered = attempts.filter(attempt => attempt.id === event.id);
    assert.equal(
      offered.length,
      1,
      `Exactly one actual producer attempt for ${event.id}`,
    );
    assert.equal(offered[0].outcome, 'accepted');
    assert.equal(offered[0].body, event.body);
    assert.equal(offered[0].time, event.timestamp);
    const physical = rows.filter(row => row.event_id === event.id);
    assert.ok(
      physical.length >= 1,
      `Final physical product row required for ${event.id}`,
    );
    for (const row of physical) {
      assert.equal(row.body, event.body);
      assert.equal(row.event_ns, event.timestamp);
    }
  }
  assert.equal(browser.alert.disabled.receipts.length, 0);
  assert.equal(browser.alert.disabled.findings.length, 0);
  assert.equal(browser.alert.disabled.executions.length, 0);
  assert.equal(browser.alert.repeatTriggerUnchanged, true);
  assert.equal(browser.alert.repeatRecoveryUnchanged, true);
  assert.equal(browser.alert.previewHadNoDelivery, true);
  assert.equal(receipts.length, 2);
  assert.equal(new Set(receipts.map(receipt => receipt.key)).size, 2);
  const recovered = browser.alert.recovered;
  assert.equal(recovered.rule._id, journey.detectionId);
  assert.equal(recovered.rule.query.sourceId, journey.sourceId);
  assert.equal(recovered.rule.state, 'OK');
  const acknowledged = recovered.executions.flatMap(execution =>
    execution.notifications
      .filter(notification => notification.status === 'acknowledged')
      .map(notification => ({ execution, notification })),
  );
  assert.equal(
    acknowledged.length,
    2,
    'Only the two captured transitions may be acknowledged',
  );
  assert.deepEqual(
    acknowledged.map(value => value.notification.key).sort(),
    receipts.map(value => value.key).sort(),
  );
  assert.ok(Number.isSafeInteger(browser.alert.prepared.boundary));
  const incidentIds = [];
  for (const [index, state] of ['ALERT', 'OK'].entries()) {
    const receipt = receipts[index];
    assert.equal(receipt.acknowledgedStatus, 200);
    const payload = JSON.parse(receipt.body);
    assert.equal(payload.state, state);
    const boundary = browser.alert.prepared.boundary + index * 60000;
    assert.equal(Number(payload.startTime), boundary - 60000);
    assert.equal(Number(payload.endTime), boundary);
    const bound = acknowledged.find(
      value => value.notification.key === receipt.key,
    );
    assert.ok(bound);
    assert.equal(Date.parse(bound.execution.windowStart), boundary);
    const findings = recovered.findings.filter(
      finding =>
        finding.state === state &&
        finding.executionId === bound.execution._id &&
        finding.lastValues?.some(
          value => Date.parse(value.startTime) === boundary - 60000,
        ),
    );
    assert.equal(findings.length, 1);
    assert.equal(findings[0].fired, state === 'ALERT');
    assert.equal(findings[0].ruleVersion, recovered.rule.version);
    assert.deepEqual(
      findings[0].lastValues.map(({ startTime, count }) => ({
        startTime,
        count,
      })),
      [
        {
          startTime: new Date(boundary - 60000).toISOString(),
          count: index === 0 ? browser.alert.prepared.events.length : 0,
        },
      ],
    );
    const execution = recovered.executions.find(
      value => value._id === findings[0].executionId,
    );
    assert.equal(execution?.status, 'completed');
    assert.equal(execution.notifications.length, 1);
    assert.equal(execution.notifications[0].key, receipt.key);
    assert.equal(execution.notifications[0].status, 'acknowledged');
    assert.equal(execution.notifications[0].state, state);
    incidentIds.push(payload.eventId);
  }
  assert.ok(incidentIds[0]);
  assert.equal(incidentIds[0], incidentIds[1]);
  return {
    status: 'passed',
    eventIds: events.map(event => event.id),
    physicalRows: events.reduce(
      (count, event) =>
        count + rows.filter(row => row.event_id === event.id).length,
      0,
    ),
    receiptKeys: receipts.map(receipt => receipt.key),
    additionalFindingsRetained: recovered.findings.length - 2,
    additionalExecutionsRetained: recovered.executions.length - 2,
  };
}
