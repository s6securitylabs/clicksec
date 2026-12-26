import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Group,
  Skeleton,
  Stack,
  Text,
} from '@mantine/core';

import type {
  PipelineLakeStatus,
  PipelineLifecycleOperation,
  PipelineUiError,
} from './types';

type Props = {
  archiveContent?: React.ReactNode;
  operation?: PipelineLifecycleOperation;
  lake?: PipelineLakeStatus;
  loading?: boolean;
  error?: PipelineUiError;
  narrow?: boolean;
  onCancel?: (operationId: string) => Promise<unknown>;
};

const operationLabel = (state: string, kind?: string) => {
  if (kind === 'export')
    return state === 'completed'
      ? 'Archive published'
      : state === 'requested'
        ? 'Archive export queued'
        : state === 'applying'
          ? 'Creating and verifying the archive'
          : state === 'recovering'
            ? 'Archive export will reconcile retained resources'
            : state === 'cancelled'
              ? 'Archive export cancelled; retained resources preserved'
              : state === 'failed'
                ? 'Archive export failed; retained resources preserved'
                : 'Archive export requires review';
  if (kind === 'restore')
    return state === 'completed'
      ? 'Archive restore reconciled'
      : state === 'requested'
        ? 'Archive restore queued'
        : state === 'replaying'
          ? 'Restoring saved records'
          : state === 'recovering'
            ? 'Checking the restore result'
            : state === 'cancelled'
              ? 'Restore cancelled; archive preserved'
              : state === 'failed'
                ? 'Restore deadline expired or failed; archive preserved'
                : 'Archive restore requires review';
  switch (state) {
    case 'requested':
      return 'Preparing the change';
    case 'quiescing':
      return 'Preserving current delivery';
    case 'draining':
      return 'Finishing current delivery';
    case 'applying':
      return 'Updating selected gateways';
    case 'verifying':
      return 'Checking the update';
    case 'replaying':
      return 'Sending held events';
    case 'completed':
      return 'Change complete';
    case 'cancelling':
      return 'Cancelling safely';
    case 'cancelled':
      return 'Change cancelled';
    case 'irrecoverable_data_loss':
      return 'Some events cannot be recovered';
    case 'reconciliation_required':
      return 'Manual review required';
    case 'failed':
      return 'Change failed';
    default:
      return 'Change status unknown';
  }
};

const archiveLabel = (lake: PipelineLakeStatus) => {
  switch (lake.status) {
    case 'healthy':
      return 'Protected and current';
    case 'stale':
      return 'Last check is out of date';
    case 'partial':
      return 'Some checks are unavailable';
    case 'failed':
      return 'Protection needs attention';
    default:
      return 'Protection status unknown';
  }
};

const archiveBadge = (lake: PipelineLakeStatus) => {
  switch (lake.status) {
    case 'healthy':
      return 'Current';
    case 'stale':
      return 'Out of date';
    case 'partial':
      return 'Incomplete';
    case 'failed':
      return 'Needs attention';
    default:
      return 'Unknown';
  }
};

const recoveryWindow = (operation: PipelineLifecycleOperation) => {
  const duration = operation.denominator.retention?.effectiveMs;
  if (duration == null) return 'Recovery window is unknown';
  const hours = Math.floor(duration / 3_600_000);
  return `Recovery window: ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
};

export default function PipelineLakePanel({
  operation,
  lake,
  loading,
  error,
  narrow,
  onCancel,
  archiveContent,
}: Props) {
  const [cancelling, setCancelling] = useState(false);
  if (loading) {
    return (
      <Stack aria-label="Loading delivery protection" gap="xs">
        <Skeleton height={42} />
        <Skeleton height={96} />
      </Stack>
    );
  }
  if (error != null) {
    return (
      <Alert role="alert" variant="danger" title="Status unavailable">
        {error.message}
      </Alert>
    );
  }

  return (
    <Card
      component="section"
      withBorder
      padding="md"
      data-testid="pipeline-lake-panel"
      data-layout={narrow ? 'narrow' : 'wide'}
      aria-labelledby="delivery-protection-title"
    >
      <Stack gap="md">
        <Group justify="space-between" align="flex-start">
          <Stack gap={2}>
            <Text component="h2" id="delivery-protection-title" fw={600}>
              Durable delivery and archive
            </Text>
            <Text size="sm" c="dimmed">
              Server-verified progress for saved delivery and recovery.
            </Text>
          </Stack>
          {lake != null && (
            <Badge color={lake.healthy ? 'green' : 'yellow'}>
              {archiveBadge(lake)}
            </Badge>
          )}
        </Group>

        {lake == null && operation == null && (
          <Text c="dimmed">No status has been reported yet.</Text>
        )}

        {lake != null && (
          <Stack gap={4} aria-label="Archive protection status">
            <Text fw={500}>{archiveLabel(lake)}</Text>
            <Text size="sm">
              Accepted {lake.counts.accepted ?? 'unknown'} · Saved{' '}
              {lake.counts.committed ?? 'unknown'} · Rejected{' '}
              {lake.counts.rejected}
            </Text>
            {lake.divergence.length > 0 && (
              <Text size="sm" c="red">
                Recorded checks disagree. Preserve the evidence and review this
                change.
              </Text>
            )}
          </Stack>
        )}

        {operation != null && (
          <Stack gap="sm" aria-label="Current change progress">
            <Group justify="space-between">
              <Text fw={600}>
                {operationLabel(operation.state, operation.kind)}
              </Text>
              <Badge>{operation.active ? 'In progress' : 'Finished'}</Badge>
            </Group>
            <Group gap="lg" align="flex-start">
              <Stack gap={0}>
                <Text size="xs" c="dimmed">
                  Original deadline
                </Text>
                <Text size="sm">{operation.originalDeadline}</Text>
              </Stack>
              <Text size="sm">
                {operation.kind === 'export'
                  ? `Selected ${operation.horizon?.exportProgress?.cohort?.cohort?.rowCount ?? 'pending'} · Published ${operation.horizon?.exportProgress?.publish?.exported ?? 'pending'}`
                  : operation.kind === 'restore'
                    ? `Restored ${operation.horizon?.finalReceipt?.restored ?? 'pending'}`
                    : recoveryWindow(operation)}
              </Text>
            </Group>
            <Stack component="ul" gap="xs" m={0} p={0}>
              {operation.denominator.members.map(member => {
                const receipt = operation.denominator.receipts.find(
                  item =>
                    item.gatewayId === member.gatewayId &&
                    item.incarnation === member.incarnation,
                );
                const lost = operation.denominator.lostMembers?.find(
                  item =>
                    item.member.gatewayId === member.gatewayId &&
                    item.member.incarnation === member.incarnation,
                );
                const recoveryAccepted = lost?.sinks.every(
                  destination => destination.rejected === 0,
                );
                return (
                  <Card
                    component="li"
                    key={`${member.gatewayId}/${member.incarnation}`}
                    withBorder
                    padding="xs"
                    style={{ listStyle: 'none' }}
                  >
                    <Stack gap={2}>
                      <Text fw={500} style={{ overflowWrap: 'anywhere' }}>
                        {member.gatewayId}
                      </Text>
                      <Text size="xs" style={{ overflowWrap: 'anywhere' }}>
                        Gateway run {member.incarnation}
                      </Text>
                      {receipt == null ? (
                        <Text size="sm">Waiting for a durable receipt</Text>
                      ) : (
                        <Group gap="md">
                          <Text size="sm">
                            Saved through item {receipt.lastOldSequence}
                          </Text>
                          <Text size="sm">
                            Change guard {receipt.fenceEpoch}
                          </Text>
                          <Text size="sm">
                            Prior version {receipt.priorRevision}
                          </Text>
                        </Group>
                      )}
                      {lost != null && (
                        <Stack gap={2} mt="xs">
                          <Text size="sm" fw={600}>
                            {lost.disposition === 'recovered_and_retired'
                              ? 'Recovered and safely retired'
                              : lost.disposition === 'return_required'
                                ? 'This gateway must return before continuing'
                                : 'Some events cannot be recovered'}
                          </Text>
                          {lost.source != null && (
                            <Text size="sm">
                              Recovered {lost.source.count} saved items
                            </Text>
                          )}
                          {recoveryAccepted && (
                            <Text size="sm">
                              Every required destination accepted the recovery
                            </Text>
                          )}
                        </Stack>
                      )}
                    </Stack>
                  </Card>
                );
              })}
            </Stack>
            {operation.active && onCancel != null && (
              <Button
                variant="danger"
                loading={cancelling}
                onClick={async () => {
                  setCancelling(true);
                  try {
                    await onCancel(operation.id);
                  } finally {
                    setCancelling(false);
                  }
                }}
              >
                Cancel this change
              </Button>
            )}
          </Stack>
        )}
      </Stack>
      {archiveContent}
    </Card>
  );
}
