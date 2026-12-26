import assert from 'node:assert/strict';

export function eventPayload(run, id, time) {
  const attribute = (key, value) => ({ key, value: { stringValue: value } });
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            attribute('service.name', 'packaged-collector-proof'),
            attribute('service.instance.id', run),
          ],
        },
        scopeLogs: [
          {
            scope: { name: 'clicksec.disposable.producer' },
            logRecords: [
              {
                timeUnixNano: time,
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: `${run}:${id}` },
                attributes: [
                  attribute('proof.run', run),
                  attribute('proof.event_id', id),
                  attribute('clicksec.team_id', 'untrusted-team'),
                  attribute('clicksec.event_id', 'untrusted-event'),
                  attribute('clicksec.replay_command_id', 'untrusted-replay'),
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

export function verifyAccounting(rows, run, expected) {
  assert.equal(
    rows.length,
    Object.values(expected).reduce((sum, event) => sum + event.count, 0),
    'Physical rows must match explicitly expected at-least-once accounting',
  );
  for (const [id, event] of Object.entries(expected)) {
    const matches = rows.filter(row => row.event_id === id);
    assert.equal(matches.length, event.count, `Wrong delivery count for ${id}`);
    for (const row of matches) {
      assert.equal(row.body, `${run}:${id}`);
      assert.equal(
        row.event_ns,
        event.time,
        'Late/replayed event time must remain unchanged',
      );
      for (const field of ['trusted_team', 'trusted_event', 'replay_command'])
        assert.equal(
          row[field],
          '',
          `Standalone ingress must strip untrusted ${field}`,
        );
    }
  }
}
