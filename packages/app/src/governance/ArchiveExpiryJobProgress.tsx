import { Alert, Badge, Button, Group, Stack, Table, Text } from '@mantine/core';

import type { ArchiveExpiryJob } from '@/governance/archiveExpiryContract';

export default function ArchiveExpiryJobProgress({
  job,
  busy,
  onReconcile,
}: {
  job: ArchiveExpiryJob;
  busy: boolean;
  onReconcile: () => void;
}) {
  return (
    <Stack gap="xs">
      <Group>
        <Text fw={600}>Archive expiry job</Text>
        <Badge>{job.status}</Badge>
      </Group>
      <Text size="sm">{job.manifestId}</Text>
      <Text size="sm">
        Retention: {job.retentionDays} days · Job version {job.version}
      </Text>
      {job.status === 'reconciliation-required' && (
        <Alert
          variant="warning"
          title="Original storage acknowledgement is uncertain"
        >
          The original-version receipts remain fenced. Reconcile the observed
          outcome before another storage operation.
        </Alert>
      )}
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Original version</Table.Th>
            <Table.Th>Receipt</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {job.steps.map(step => (
            <Table.Tr key={step.index}>
              <Table.Td>{step.index + 1}</Table.Td>
              <Table.Td>
                {step.state === 'complete'
                  ? 'Complete'
                  : step.state === 'submitted'
                    ? 'Submitted'
                    : 'Planned'}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {job.status === 'reconciliation-required' && (
        <Button variant="secondary" disabled={busy} onClick={onReconcile}>
          Reconcile archive job
        </Button>
      )}
    </Stack>
  );
}
