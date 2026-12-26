import assert from 'node:assert/strict';
import { eventPayload } from './packaged-collector-accounting.mjs';
import { digest } from './packaged-collector-runtime.mjs';

export function producerEvent(run, id, time, padding = '') {
  assert.match(run, /^standard-[a-f0-9]+$/u);
  assert.match(id, /^[a-z0-9-]+$/u);
  assert.match(time, /^\d+$/u);
  const payload = eventPayload(run, id, time);
  const body = `${run}:${id}${padding}`;
  payload.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue = body;
  return {
    id,
    time,
    body,
    payload,
    payloadSha256: digest(JSON.stringify(payload)),
  };
}

// A transport failure is not a refusal: the server might have admitted the body.
// OTLP partial success is unambiguous only for our one-record requests.
export function classifyResponse(status, text) {
  if ([401, 403].includes(status)) return 'refused-auth';
  let body;
  try {
    body = JSON.parse(text || '{}');
  } catch {
    return 'ambiguous';
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body))
    return 'ambiguous';
  if (
    body.partialSuccess !== undefined &&
    (body.partialSuccess === null ||
      typeof body.partialSuccess !== 'object' ||
      Array.isArray(body.partialSuccess))
  )
    return 'ambiguous';
  if (status === 200) {
    const rejected = String(body.partialSuccess?.rejectedLogRecords ?? 0);
    if (rejected === '0') return 'accepted';
    if (rejected === '1') return 'refused-admission';
    return 'ambiguous';
  }
  if (
    [429, 500, 502, 503, 504].includes(status) &&
    /(?:sending )?queue is full|queue capacity|queue overflow/iu.test(
      body.message ?? '',
    )
  )
    return 'refused-admission';
  return 'ambiguous';
}

export function reconcileProducer(rows, attempts) {
  assert.ok(Array.isArray(rows));
  const events = new Map();
  for (const attempt of attempts) {
    assert.ok(
      ['accepted', 'refused-auth', 'refused-admission', 'ambiguous'].includes(
        attempt.outcome,
      ),
    );
    const event = events.get(attempt.id) ?? {
      body: attempt.body,
      time: attempt.time,
      accepted: 0,
      ambiguous: 0,
      refused: 0,
    };
    assert.equal(
      event.body,
      attempt.body,
      'Repeated producer IDs must have identical bodies',
    );
    assert.equal(
      event.time,
      attempt.time,
      'Repeated producer IDs must have identical nanoseconds',
    );
    if (attempt.outcome === 'accepted') event.accepted += 1;
    else if (attempt.outcome === 'ambiguous') event.ambiguous += 1;
    else event.refused += 1;
    events.set(attempt.id, event);
  }
  const counts = {};
  for (const row of rows) {
    const event = events.get(row.event_id);
    assert.ok(event, `Unaccounted physical row ${row.event_id}`);
    assert.ok(
      event.accepted + event.ambiguous > 0,
      `Refused producer appeared: ${row.event_id}`,
    );
    assert.equal(row.body, event.body, `Body changed for ${row.event_id}`);
    assert.equal(
      row.event_ns,
      event.time,
      `Nanoseconds changed for ${row.event_id}`,
    );
    for (const field of ['trusted_team', 'trusted_event', 'replay_command'])
      assert.equal(
        row[field],
        '',
        `Baseline ingress must strip forged ${field}`,
      );
    counts[row.event_id] = (counts[row.event_id] ?? 0) + 1;
  }
  const accounting = {};
  for (const [id, event] of events) {
    const physicalRows = counts[id] ?? 0;
    assert.ok(
      physicalRows >= event.accepted,
      `Acknowledged producer missing: ${id}`,
    );
    accounting[id] = {
      ...event,
      physicalRows,
      surplusRows: Math.max(0, physicalRows - event.accepted),
      // Surplus can be at-least-once redelivery or an ambiguous admission, not exactly-once proof.
      ambiguousAdmissionUnresolved: event.ambiguous > 0,
    };
  }
  return {
    physicalRows: rows.length,
    events: accounting,
    semantics: 'at-least-once; raw physical rows, no deduplication',
  };
}
