import { deriveParquetOwnerPrefix } from '@/lake/parquetManifest';
import {
  buildArchiveFilterSql,
  buildReplayLookupSql,
  clickHouseReplayRow,
  replayEventFromRow,
  replayLookupFound,
  replayReceiptMarker,
  validateRestoreManifestAuthority,
  verifyRestoreObjectObservation,
} from '@/lifecycle/productionReplayClickHouse';

const owner = {
  teamId: '64b000000000000000000001',
  pipelineId: '64b000000000000000000002',
  fenceEpoch: 7,
};
const receiptNonce = '9'.repeat(64);

describe('production archive replay query', () => {
  it('derives restore objects only from a closed manifest owned by the pipeline', () => {
    const authority = {
      version: 'clicksec-parquet-manifest-v1' as const,
      manifestId: '60000000-0000-4000-8000-000000000099',
      manifestHash: 'b'.repeat(64),
      teamId: owner.teamId,
      pipelineId: owner.pipelineId,
      identityVersion: 'clicksec.event-id.v1' as const,
      identityHash: 'a'.repeat(64),
      schemaHash: 'c'.repeat(64),
      rowCount: 1,
      totalBytes: 32,
      writeClosed: true as const,
      objects: [
        {
          key: `${deriveParquetOwnerPrefix(owner)}/exports/command-token/part.parquet`,
          checksum: 'd'.repeat(64),
          bytes: 32,
        },
      ],
    };
    const horizon = {
      profile: 'small-restore' as const,
      owner,
      identity: {
        version: 'clicksec.event-id.v1' as const,
        hash: 'a'.repeat(64),
        count: 1,
      },
      destination: {
        kind: 'clickhouse' as const,
        destinationId: '60000000-0000-4000-8000-000000000001',
        duplicatePolicy: 'exact-id-logical' as const,
      },
      source: {
        kind: 'manifest' as const,
        manifestId: authority.manifestId,
        manifestHash: authority.manifestHash,
      },
    };
    expect(validateRestoreManifestAuthority(authority, horizon)).toEqual({
      manifestId: authority.manifestId,
      manifestHash: authority.manifestHash,
      teamId: owner.teamId,
      pipelineId: owner.pipelineId,
      objects: authority.objects,
    });
    expect(() =>
      validateRestoreManifestAuthority(
        { ...authority, pipelineId: '64b000000000000000000009' },
        horizon,
      ),
    ).toThrow('owner');
    expect(() =>
      validateRestoreManifestAuthority(
        { ...authority, manifestHash: 'e'.repeat(64) },
        horizon,
      ),
    ).toThrow('digest');
  });

  it('requires the stored checksum and byte count before reading a restore object', () => {
    const object = {
      key: `${deriveParquetOwnerPrefix(owner)}/exports/command-token/part.parquet`,
      checksum: 'd'.repeat(64),
      bytes: 32,
    };
    expect(
      verifyRestoreObjectObservation(object, {
        checksum: object.checksum,
        bytes: '32',
      }),
    ).toEqual(object);
    expect(() =>
      verifyRestoreObjectObservation(object, {
        checksum: 'e'.repeat(64),
        bytes: '32',
      }),
    ).toThrow('checksum');
    expect(() =>
      verifyRestoreObjectObservation(object, {
        checksum: object.checksum,
        bytes: '31',
      }),
    ).toThrow('checksum');
  });

  it('maps admitted filters to typed ClickHouse parameters', () => {
    expect(
      buildArchiveFilterSql([
        { field: 'severity_number', operator: 'gte', value: 10 },
        { field: 'service_name', operator: 'eq', value: 'payments' },
        { field: 'trace_id', operator: 'lte', value: 'ff' },
      ]),
    ).toBe(
      'severity_number >= {filter0:Float64} AND service_name = {filter1:String} AND trace_id <= {filter2:String}',
    );
  });

  it('looks up replay commands through the materialized tenant identity', () => {
    const sql = buildReplayLookupSql('default', 'otel_logs');
    expect(sql).toContain('__clicksec_team_id={team:String}');
    expect(sql).toContain(
      "LogAttributes['clicksec.replay_command_id']={command:String}",
    );
    expect(sql).not.toContain('WHERE TeamId=');
  });

  it('binds a replay receipt to a durable unpredictable nonce, owner and command', () => {
    const marker = replayReceiptMarker('command-1', owner, receiptNonce);
    expect(marker).toMatch(/^[a-f0-9]{64}$/);
    expect(marker).not.toBe('command-1');
    expect(marker).not.toBe(
      replayReceiptMarker(
        'command-1',
        { ...owner, pipelineId: 'other' },
        receiptNonce,
      ),
    );
    expect(marker).not.toBe(
      replayReceiptMarker(
        'command-1',
        { ...owner, teamId: 'other' },
        receiptNonce,
      ),
    );
    expect(marker).not.toBe(
      replayReceiptMarker('command-2', owner, receiptNonce),
    );
    expect(marker).not.toBe(
      replayReceiptMarker('command-1', owner, '8'.repeat(64)),
    );
    expect(() =>
      replayReceiptMarker('command-1', owner, 'public-command-id'),
    ).toThrow('nonce');
  });

  it('restores identity from either archive or exact-export column names', () => {
    expect(
      replayEventFromRow(
        {
          __clicksec_event_id: '1'.repeat(64),
          __clicksec_identity_version: 'clicksec.event-id.v1',
          team_id: owner.teamId,
          pipeline_id: owner.pipelineId,
          timestamp: '2026-09-04T00:00:00.000Z',
        },
        owner,
        'clicksec.event-id.v1',
      ),
    ).toMatchObject({
      eventId: '1'.repeat(64),
      eventIdVersion: 'clicksec.event-id.v1',
    });
  });

  it('rejects replay rows without exact persisted pipeline ownership', () => {
    expect(() =>
      replayEventFromRow(
        {
          __clicksec_event_id: '1'.repeat(64),
          __clicksec_identity_version: 'clicksec.event-id.v1',
          team_id: owner.teamId,
          pipeline_id: '64b000000000000000000009',
        },
        owner,
        'clicksec.event-id.v1',
      ),
    ).toThrow('ownership');
    expect(() =>
      replayEventFromRow(
        {
          __clicksec_event_id: '1'.repeat(64),
          __clicksec_identity_version: 'clicksec.event-id.v1',
        },
        owner,
        'clicksec.event-id.v1',
      ),
    ).toThrow('ownership');
  });

  it('preserves the original log fields while applying trusted replay identity', () => {
    expect(
      clickHouseReplayRow(
        'command-1',
        {
          teamId: owner.teamId,
          pipelineId: owner.pipelineId,
          eventId: '1'.repeat(64),
          eventIdVersion: 'clicksec.event-id.v1',
          bytes: 32,
          payload: {
            event_time: '2026-09-04T00:00:00.000Z',
            team_id: owner.teamId,
            pipeline_id: owner.pipelineId,
            body: 'outer',
            raw: {
              Body: 'preserved',
              TraceId: 'trace-1',
              LogAttributes: {
                safe: 'value',
                'clicksec.team_id': 'foreign',
                'clicksec.replay_command_id': 'untrusted-archive-marker',
              },
            },
          },
        },
        receiptNonce,
      ),
    ).toMatchObject({
      Body: 'preserved',
      TraceId: 'trace-1',
      LogAttributes: {
        safe: 'value',
        'clicksec.team_id': owner.teamId,
        'clicksec.replay_command_id': replayReceiptMarker(
          'command-1',
          owner,
          receiptNonce,
        ),
      },
    });
  });

  it('maps the admitted flat archive schema back to the hot log schema', () => {
    expect(
      clickHouseReplayRow(
        'command-2',
        {
          teamId: owner.teamId,
          pipelineId: owner.pipelineId,
          eventId: '2'.repeat(64),
          eventIdVersion: 'clicksec.event-id.v1',
          bytes: 64,
          payload: {
            event_time: '2026-09-04T00:00:00.000Z',
            team_id: owner.teamId,
            pipeline_id: owner.pipelineId,
            trace_id: 'trace-2',
            span_id: 'span-2',
            severity_text: 'WARN',
            severity_number: 13,
            service_name: 'payments',
            body: 'flat archive body',
            log_attributes: { retained: 'yes' },
          },
        },
        receiptNonce,
      ),
    ).toMatchObject({
      Timestamp: '2026-09-04T00:00:00.000Z',
      TraceId: 'trace-2',
      SpanId: 'span-2',
      SeverityText: 'WARN',
      SeverityNumber: 13,
      ServiceName: 'payments',
      Body: 'flat archive body',
      LogAttributes: {
        retained: 'yes',
        'clicksec.event_id': '2'.repeat(64),
      },
    });
  });
});

describe('production ClickHouse replay lookup', () => {
  it('treats any durable command-stamped row as evidence that the insert happened', () => {
    expect(replayLookupFound(4, 4)).toBe(true);
    expect(replayLookupFound(8, 4)).toBe(true);
    expect(replayLookupFound(1, 4)).toBe(true);
    expect(replayLookupFound(0, 4)).toBe(false);
    expect(replayLookupFound(Number.NaN, 4)).toBe(false);
  });
});
