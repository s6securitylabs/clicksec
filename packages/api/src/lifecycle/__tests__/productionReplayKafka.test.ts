import { Buffer } from 'node:buffer';

import { deriveLakeLayout } from '@/lake/layout';
import {
  lookupComplete,
  replayEventFromKafkaMessage,
  replayEventIdFromRecord,
} from '@/lifecycle/productionReplayKafka';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
};
const layout = deriveLakeLayout(owner);

const message = (value: Record<string, unknown>) => ({
  key: null,
  value: Buffer.from(JSON.stringify(value)),
  timestamp: '0',
  attributes: 0,
  offset: '1',
  size: 1,
});

describe('production replay buffer records', () => {
  it('maps only the authenticated owner tokens back to the owner identity', () => {
    expect(
      replayEventFromKafkaMessage(
        message({
          team_token: layout.teamToken,
          pipeline_token: layout.pipelineToken,
          event_id: '1'.repeat(64),
          identity_version: 'clicksec.event-id.v1',
          raw: { Body: 'preserved' },
        }),
        owner,
      ),
    ).toMatchObject({
      teamId: owner.teamId,
      pipelineId: owner.pipelineId,
      eventId: '1'.repeat(64),
      eventIdVersion: 'clicksec.event-id.v1',
    });
  });

  it('fails closed when a buffer record carries foreign routing tokens', () => {
    expect(() =>
      replayEventFromKafkaMessage(
        message({
          team_token: '0'.repeat(24),
          pipeline_token: layout.pipelineToken,
          event_id: '1'.repeat(64),
          identity_version: 'clicksec.event-id.v1',
        }),
        owner,
      ),
    ).toThrow('Replay record owner does not match');
  });
});

describe('production external replay lookup records', () => {
  const commandId = 'c'.repeat(64);
  const record = (input: {
    key?: string;
    value?: Record<string, unknown>;
    headers?: Record<string, Buffer>;
  }) => ({
    key: input.key == null ? null : Buffer.from(input.key),
    value:
      input.value == null ? null : Buffer.from(JSON.stringify(input.value)),
    headers: input.headers ?? {},
    timestamp: '0',
    attributes: 0,
    offset: '1',
  });

  it('reads the exact event identity from the delivery header before the payload', () => {
    expect(
      replayEventIdFromRecord(
        record({
          key: commandId,
          value: { event_id: '2'.repeat(64) },
          headers: { 'clicksec-event-id': Buffer.from('1'.repeat(64)) },
        }),
        commandId,
      ),
    ).toBe('1'.repeat(64));
    expect(
      replayEventIdFromRecord(
        record({ key: commandId, value: { event_id: '2'.repeat(64) } }),
        commandId,
      ),
    ).toBe('2'.repeat(64));
  });

  it('ignores records for other commands and refuses malformed identities', () => {
    expect(
      replayEventIdFromRecord(
        record({ key: 'a'.repeat(64), value: { event_id: '2'.repeat(64) } }),
        commandId,
      ),
    ).toBeUndefined();
    expect(() =>
      replayEventIdFromRecord(
        record({ key: commandId, value: { event_id: 'not-a-digest' } }),
        commandId,
      ),
    ).toThrow('Replay destination record identity is invalid');
    expect(() =>
      replayEventIdFromRecord(record({ key: commandId }), commandId),
    ).toThrow('Replay destination record identity is invalid');
  });

  it('treats a lookup as complete only when every partition reached its observed end offset', () => {
    const ends = [
      { partition: 0, low: '0', high: '4' },
      { partition: 1, low: '0', high: '0' },
    ];
    expect(lookupComplete(ends, new Map([[0, 3]]))).toBe(true);
    expect(lookupComplete(ends, new Map([[0, 2]]))).toBe(false);
    expect(lookupComplete(ends, new Map())).toBe(false);
    expect(lookupComplete([], new Map())).toBe(true);
  });
});
