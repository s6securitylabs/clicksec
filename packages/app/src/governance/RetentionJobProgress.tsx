import { Alert, Badge, Button, Group, Stack, Table, Text } from '@mantine/core';

import type { RetentionJob } from '@/governance/retentionApi';

const tableNames = new Map<RetentionJob['steps'][number]['table'], string>([
  ['otel_logs', 'Logs'],
  ['otel_traces', 'Traces'],
  ['otel_metrics_gauge', 'Gauge metrics'],
  ['otel_metrics_sum', 'Sum metrics'],
  ['otel_metrics_histogram', 'Histogram metrics'],
  ['otel_metrics_exponential_histogram', 'Exponential histogram metrics'],
  ['otel_metrics_summary', 'Summary metrics'],
  ['hyperdx_sessions', 'Session replays'],
]);
const states = new Map<RetentionJob['steps'][number]['state'], string>([
  ['planned', 'Planned'],
  ['submitted', 'Submitted'],
  ['complete', 'Complete'],
]);
const statuses = new Map<RetentionJob['status'], string>([
  ['queued', 'Queued'],
  ['running', 'Running'],
  ['reconciliation-required', 'Reconciliation required'],
  ['complete', 'Complete'],
  ['cancelled', 'Cancelled'],
]);

export default function RetentionJobProgress({
  job,
  busy,
  onReconcile,
  onCancel,
}: {
  job: RetentionJob;
  busy: boolean;
  onReconcile: () => void;
  onCancel: () => void;
}) {
  return (
    <Stack gap="xs">
      <Group>
        <Badge>{statuses.get(job.status)}</Badge>
        <Text size="sm">
          Job {job.jobId}, version {job.version}
        </Text>
      </Group>
      <Text size="sm">
        {job.steps.filter(step => step.state === 'complete').length} of 8 tables
        complete. Retention: {job.retentionDays} days.
      </Text>
      <Text size="sm">
        Storage receipt cutoff (nanoseconds):{' '}
        <Text component="span" ff="monospace">
          {job.cutoffNanos}
        </Text>
      </Text>
      <Text size="sm">
        Created: {new Date(job.createdAt).toLocaleString()}
        {job.completedAt &&
          ` · ${job.status === 'cancelled' ? 'Cancelled' : 'Completed'}: ${new Date(job.completedAt).toLocaleString()}`}
      </Text>
      <Table.ScrollContainer minWidth={360}>
        <Table aria-label="Hot retention table receipts">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Table</Table.Th>
              <Table.Th>Receipt</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {job.steps.map(step => (
              <Table.Tr key={step.table}>
                <Table.Td>{tableNames.get(step.table)}</Table.Td>
                <Table.Td>{states.get(step.state)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {job.status === 'reconciliation-required' && (
        <Alert variant="warning" title="Storage receipt needs reconciliation">
          <Stack gap="xs">
            <Text size="sm">
              Submission acknowledgement is uncertain. Reconcile the observed
              storage receipts before another run. This checks the existing job
              without blindly resubmitting it.
            </Text>
            <Button variant="secondary" disabled={busy} onClick={onReconcile}>
              Reconcile job
            </Button>
            <Button variant="danger" disabled={busy} onClick={onCancel}>
              Cancel job
            </Button>
          </Stack>
        </Alert>
      )}
      {job.status === 'cancelled' && (
        <Alert variant="info" title="Hot retention job cancelled">
          Data already removed stays removed. No further tables will be expired
          by this job. Archived originals remain retained.
        </Alert>
      )}
    </Stack>
  );
}
