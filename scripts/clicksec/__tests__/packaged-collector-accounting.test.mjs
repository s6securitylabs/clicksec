import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  eventPayload,
  verifyAccounting,
} from '../packaged-collector-accounting.mjs';

test('OTLP carries exact producer IDs and original nanosecond event time', () => {
  const payload = eventPayload('run-1', 'late', '1791500000000000000');
  const log = payload.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.equal(log.timeUnixNano, '1791500000000000000');
  assert.equal(log.body.stringValue, 'run-1:late');
  assert.ok(
    log.attributes.some(
      a => a.key === 'proof.event_id' && a.value.stringValue === 'late',
    ),
  );
  assert.ok(log.attributes.some(a => a.key === 'clicksec.team_id'));
});

test('accounting admits explicit replay duplicates without inventing deduplication', () => {
  const row = {
    event_id: 'replay',
    body: 'run-1:replay',
    event_ns: '1791500000000000000',
    trusted_team: '',
    trusted_event: '',
    replay_command: '',
  };
  verifyAccounting([row, row], 'run-1', {
    replay: { count: 2, time: row.event_ns },
  });
});

test('accounting rejects loss, unexpected/refused IDs, excess duplicates, changed time and forged identity', () => {
  const row = {
    event_id: 'first',
    body: 'run-1:first',
    event_ns: '1791500000000000000',
    trusted_team: '',
    trusted_event: '',
    replay_command: '',
  };
  const expected = { first: { count: 1, time: row.event_ns } };
  for (const rows of [
    [],
    [row, row],
    [{ ...row, event_id: 'refused' }],
    [{ ...row, event_ns: '0' }],
    [{ ...row, trusted_team: 'forged' }],
    [{ ...row, trusted_event: 'forged' }],
    [{ ...row, replay_command: 'forged' }],
    [{ ...row, body: 'wrong' }],
  ]) {
    assert.throws(() => verifyAccounting(rows, 'run-1', expected));
  }
});
