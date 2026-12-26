import { join } from 'node:path';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import type { createArchiveLiveFixture } from '@/lake/__tests__/archiveLiveFixture';
import type { ArchiveSignal, ArchiveTable } from '@/lake/archiveSignals';
import type { LakeExportManifestAuthority } from '@/models/lakeExportManifest';
const date = '2020-01-02 03:04:05';

export function nativeArchiveFixturePoint(
  signal: ArchiveSignal,
  attrs: Record<string, string>,
  table: ArchiveTable,
) {
  const common = {
    ServiceName: 'archive-proof',
    ResourceAttributes: { resource: 'preserved' },
    ScopeAttributes: { scope: 'preserved' },
    ScopeName: 'original-scope',
    ScopeVersion: '1',
  };
  const metric = {
    ...common,
    Attributes: attrs,
    MetricName: table,
    MetricUnit: 'ms',
    MetricDescription: 'full native point',
    TimeUnix: date,
    StartTimeUnix: '2020-01-02 03:00:00',
    Flags: 1,
    Count: '9007199254740993',
    Sum: 42.25,
    Min: 0.5,
    Max: 22.5,
    AggregationTemporality: 2,
    Value: 42.25,
    IsMonotonic: true,
    BucketCounts: ['9007199254740992', '1'],
    ExplicitBounds: [1.5, 10.25],
    Scale: -3,
    ZeroCount: '9007199254740993',
    PositiveOffset: -2,
    PositiveBucketCounts: ['9007199254740993'],
    NegativeOffset: 2,
    NegativeBucketCounts: ['1'],
    'ValueAtQuantiles.Quantile': [0.5, 0.99],
    'ValueAtQuantiles.Value': [10.5, 20.5],
    'Exemplars.FilteredAttributes': [{ example: 'yes' }],
    'Exemplars.TimeUnix': [date],
    'Exemplars.Value': [41.75],
    'Exemplars.SpanId': ['1234567890123456'],
    'Exemplars.TraceId': ['12345678901234567890123456789012'],
  };
  const log = {
    ...common,
    Timestamp: `${date}.123456789`,
    LogAttributes: attrs,
    Body: 'native log',
    TraceId: '12345678901234567890123456789012',
    SpanId: '1234567890123456',
    EventName: 'native.event',
  };
  const trace = {
    ...common,
    Timestamp: `${date}.123456789`,
    SpanAttributes: attrs,
    SpanName: 'native span',
    TraceId: '12345678901234567890123456789012',
    SpanId: '1234567890123456',
    ParentSpanId: '6543210987654321',
    Duration: '9007199254740993',
    StatusCode: 'ERROR',
    StatusMessage: 'native status',
    'Events.Timestamp': [`${date}.234567891`],
    'Events.Name': ['native event'],
    'Events.Attributes': [{ event: 'value' }],
    'Links.TraceId': ['22222222222222222222222222222222'],
    'Links.SpanId': ['2222222222222222'],
    'Links.TraceState': ['vendor=original'],
    'Links.Attributes': [{ link: 'value' }],
  };

  return signal === 'logs' ? log : signal === 'traces' ? trace : metric;
}

export async function assertIndependentArchiveRead(
  fixture: Awaited<ReturnType<typeof createArchiveLiveFixture>>,
  manifest: LakeExportManifestAuthority,
  count: number,
  signal: ArchiveSignal,
  table: ArchiveTable,
) {
  const parquetPath = join(fixture.directory, `${table}.parquet`);
  await fixture.request(
    `${fixture.bucket}/${manifest!.objects[0].key}${manifest.objects[0].versionId == null ? '' : `?versionId=${encodeURIComponent(manifest.objects[0].versionId)}`}`,
    ['-o', parquetPath],
  );
  const openReader = await execFile(
    process.env.CLICKSEC_ARCHIVE_OPEN_READER_PYTHON ?? 'python3',
    [
      '-c',
      'import json,sys,hashlib; import pyarrow as pa; import pyarrow.parquet as pq; path=sys.argv[1]; data=pq.read_table(path); ids=data.column("event_id").to_pylist(); large=next((n for n in ("Count","Duration") if n in data.column_names),None); print(json.dumps({"count":data.num_rows,"identities":len(set(ids)),"signals":list(set(data.column("archive_signal").to_pylist())),"checksum":hashlib.file_digest(open(path,"rb"),"sha256").hexdigest(),"largeValues":data.column(large).cast(pa.string()).to_pylist() if large else [],"nanoseconds":data.column("Timestamp").cast(pa.int64()).cast(pa.string()).to_pylist() if "Timestamp" in data.column_names else []}))',
      parquetPath,
    ],
  );
  expect(JSON.parse(openReader.stdout)).toMatchObject({
    count,
    identities: count,
    signals: [signal],
    checksum: manifest!.objects[0].checksum,
    ...([
      'otel_traces',
      'otel_metrics_histogram',
      'otel_metrics_exponential_histogram',
      'otel_metrics_summary',
    ].includes(table)
      ? {
          largeValues: Array.from({ length: count }, () => '9007199254740993'),
        }
      : {}),
  });
}
