import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Code,
  Group,
  Select,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import EmptyState from '@/components/EmptyState';
import { NOW } from '@/config';
import type {
  ArchiveExportRequest,
  ArchiveList,
  ArchiveRead,
} from '@/pipelines/archiveTypes';

type Props = {
  data?: ArchiveList;
  loading?: boolean;
  error?: string;
  operationActive?: boolean;
  onExport: (request: ArchiveExportRequest) => Promise<unknown>;
  onQuery: (manifestId: string) => Promise<ArchiveRead>;
  onRestore: (manifestId: string) => Promise<unknown>;
  onRefresh: () => Promise<unknown>;
};
const tables = [
  { value: 'otel_logs', label: 'Logs' },
  { value: 'otel_traces', label: 'Traces' },
  { value: 'otel_metrics_gauge', label: 'Metric gauges' },
  { value: 'otel_metrics_sum', label: 'Metric sums' },
  { value: 'otel_metrics_histogram', label: 'Metric histograms' },
  {
    value: 'otel_metrics_exponential_histogram',
    label: 'Metric exponential histograms',
  },
  { value: 'otel_metrics_summary', label: 'Metric summaries' },
];

export default function PipelineArchiveWorkspace({
  data,
  loading,
  error,
  operationActive,
  onExport,
  onQuery,
  onRestore,
  onRefresh,
}: Props) {
  const [table, setTable] = useState('otel_logs');
  const [start, setStart] = useState(() =>
    new Date(NOW - 86400000).toISOString(),
  );
  const [end, setEnd] = useState(() => new Date(NOW).toISOString());
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [read, setRead] = useState<ArchiveRead>();
  const [notice, setNotice] = useState<string>();
  const act = async (name: string, fn: () => Promise<unknown>) => {
    setFailure(undefined);
    setNotice(undefined);
    setPending(name);
    try {
      await fn();
    } catch (error) {
      setFailure(
        error instanceof Error
          ? error.message
          : error != null && typeof error === 'object' && 'message' in error
            ? String(error.message)
            : 'Archive request failed',
      );
    } finally {
      setPending(undefined);
    }
  };
  const disabled = !data?.operatorAllowed || operationActive || pending != null;
  const exportArchive = () =>
    act('export', async () => {
      const signal =
        table === 'otel_logs'
          ? 'logs'
          : table === 'otel_traces'
            ? 'traces'
            : 'metrics';
      await onExport({
        signal,
        table,
        start,
        end,
        rowLimit: 10000,
        byteLimit: 32 * 1024 * 1024,
      });
      setNotice(
        'Export queued. The archive appears after encrypted object readback and manifest publication.',
      );
    });
  return (
    <Stack component="section" aria-label="Archive exports" gap="sm">
      <Text component="h3" fw={600}>
        Archive and restore
      </Text>
      <Text size="sm">
        This archive depends on successful ClickHouse ingestion. Export, query
        and restore use immutable Parquet manifests; Kafka and a catalog are not
        required.
      </Text>
      {error || failure ? (
        <Alert variant="danger" title="Archive unavailable" role="alert">
          {failure ?? error}
        </Alert>
      ) : null}
      {notice ? (
        <Alert variant="info" role="status">
          {notice}
        </Alert>
      ) : null}
      {loading ? <Text role="status">Loading archive manifests…</Text> : null}
      {!data?.exportAvailable ? (
        <Alert variant="warning">
          Archive export is not configured for this deployment.
        </Alert>
      ) : null}
      {data && !data.operatorAllowed ? (
        <Alert variant="info">
          Operator authority is required to export or restore archives.
        </Alert>
      ) : null}
      <Select
        label="Signal and data type"
        data={tables}
        value={table}
        onChange={value => value && setTable(value)}
        disabled={disabled}
      />
      <Group grow align="flex-start">
        <TextInput
          label="Start time (UTC ISO)"
          value={start}
          onChange={e => setStart(e.currentTarget.value)}
          disabled={disabled}
        />
        <TextInput
          label="End time (UTC ISO)"
          value={end}
          onChange={e => setEnd(e.currentTarget.value)}
          disabled={disabled}
        />
      </Group>
      <Group>
        <Button
          variant="primary"
          disabled={disabled || !data?.exportAvailable}
          loading={pending === 'export'}
          onClick={exportArchive}
        >
          Export archive
        </Button>
        <Button
          variant="secondary"
          disabled={pending != null}
          onClick={() => act('refresh', onRefresh)}
        >
          Refresh archives
        </Button>
      </Group>
      {data?.manifests.length === 0 ? (
        <EmptyState
          title="No archives yet"
          description="Export a bounded time range to create a checked archive."
        />
      ) : null}
      {data?.manifests.map(manifest => (
        <Card withBorder key={manifest.manifestId} padding="sm">
          <Stack gap="xs">
            <Text fw={600}>
              {manifest.signal} · {manifest.rowCount.toLocaleString()} saved
              records
            </Text>
            <Text size="sm">
              {manifest.table} · {(manifest.totalBytes / 1024).toFixed(1)} KiB ·{' '}
              {manifest.createdAt}
            </Text>
            <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
              {manifest.sourceRange?.start} → {manifest.sourceRange?.end}
            </Text>
            <Group>
              <Button
                variant="secondary"
                disabled={pending != null}
                loading={pending === `read-${manifest.manifestId}`}
                onClick={() =>
                  act(`read-${manifest.manifestId}`, async () => {
                    setRead(await onQuery(manifest.manifestId));
                  })
                }
              >
                Read archive
              </Button>
              <Button
                variant="primary"
                disabled={disabled || !data.restoreAvailable}
                loading={pending === `restore-${manifest.manifestId}`}
                onClick={() =>
                  act(`restore-${manifest.manifestId}`, async () => {
                    await onRestore(manifest.manifestId);
                    setNotice(
                      'Restore queued. Progress completes after exact destination reconciliation.',
                    );
                  })
                }
              >
                Restore archive
              </Button>
            </Group>
          </Stack>
        </Card>
      ))}
      {read ? (
        <Stack aria-label="Archive query results">
          <Text>
            {read.status} · {read.totalRows} records
          </Text>
          <Code block style={{ maxHeight: 400, overflow: 'auto' }}>
            {JSON.stringify(read.rows, null, 2)}
          </Code>
        </Stack>
      ) : null}
    </Stack>
  );
}
