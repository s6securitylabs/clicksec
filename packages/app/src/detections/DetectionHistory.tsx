import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  Paper,
  Stack,
  Text,
  Textarea,
} from '@mantine/core';

import { AddFindingToCase } from '@/cases/AddFindingToCase';
import {
  type DetectionExecution,
  useDetectionExecutions,
  useDetectionFindings,
  useDetectionGaps,
  useDetectionMutation,
} from '@/detections/api';
import { DeliveryList } from '@/detections/DeliveryList';
import {
  FindingTimes,
  MissedPeriods,
  RuleTimeBasis,
  UncheckedLogs,
} from '@/detections/FindingTimes';
import type { DetectionFinding } from '@/detections/types';

function ExecutionReview({
  execution,
  id,
  canEdit,
}: {
  execution: DetectionExecution;
  id: string;
  canEdit: boolean;
}) {
  const [reason, setReason] = useState('');
  const mutation = useDetectionMutation();
  const reconcile = (decision: 'confirm_delivered' | 'confirm_not_delivered') =>
    mutation.mutate({
      action: 'reconcile',
      id,
      executionId: execution._id,
      expectedVersion: execution.version,
      decision,
      reason: reason.trim(),
    });
  return (
    <Paper withBorder p="sm">
      <Stack gap="xs">
        <Group>
          <Badge
            color={
              execution.status === 'needs_reconciliation' ? 'orange' : 'gray'
            }
          >
            {execution.status.replaceAll('_', ' ')}
          </Badge>
          <Text size="sm">
            {new Date(execution.windowStart).toLocaleString()} · rule version{' '}
            {execution.ruleVersion}
          </Text>
        </Group>
        {execution.shortened && (
          <Text size="xs">
            The result was too large to keep in full.{' '}
            {execution.shortened.groups > 0
              ? `${execution.shortened.groups} groups were left out.`
              : 'Only the newest value of each group was kept.'}
          </Text>
        )}
        {execution.notifications.map(notification => (
          <Text size="xs" key={notification.key}>
            {notification.group || 'All events'} · {notification.state} ·
            destination {notification.targetId} · receipt {notification.status}
          </Text>
        ))}
        {execution.status === 'needs_reconciliation' && (
          <>
            <Text size="sm">
              Automatic evaluation is held until an operator reconciles this
              execution. Verify each listed destination before recording a
              decision.
            </Text>
            <Text size="xs" c="dimmed">
              The decision covers all uncertain receipts shown for this
              execution. “Not delivered” abandons this window; it does not
              resend the notification. A later window can evaluate after
              reconciliation.
            </Text>
            {canEdit && (
              <>
                <Textarea
                  label="Reconciliation reason"
                  value={reason}
                  maxLength={2048}
                  onChange={event => setReason(event.currentTarget.value)}
                />
                <Group>
                  <Button
                    variant="secondary"
                    disabled={!reason.trim() || mutation.isPending}
                    onClick={() => reconcile('confirm_delivered')}
                  >
                    Confirm delivered
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={!reason.trim() || mutation.isPending}
                    onClick={() => reconcile('confirm_not_delivered')}
                  >
                    Confirm not delivered
                  </Button>
                </Group>
              </>
            )}
          </>
        )}
        {execution.decisions.map(decision => (
          <Text
            size="xs"
            key={`${decision.at}-${decision.action}-${decision.reason}`}
          >
            {decision.action.replaceAll('_', ' ')} · {decision.reason} ·{' '}
            {new Date(decision.at).toLocaleString()}
          </Text>
        ))}
        {mutation.error && (
          <Alert variant="danger" title="Could not reconcile execution">
            Your reason is kept. Reload if another operator changed this
            execution.
          </Alert>
        )}
      </Stack>
    </Paper>
  );
}

export function DetectionHistory({
  id,
  name,
  canEdit,
  canInvestigate,
}: {
  id: string;
  name: string;
  canEdit: boolean;
  canInvestigate: boolean;
}) {
  const findings = useDetectionFindings(id);
  const executions = useDetectionExecutions(id);
  const gaps = useDetectionGaps(id);
  const notificationStatus = (finding: DetectionFinding) => {
    if (finding.suppressed) return 'Notification suppressed';
    const problem = finding.state === 'ALERT' || finding.state === 'PENDING';
    const execution =
      !executions.isLoading && !executions.error
        ? executions.data?.find(item => item._id === finding.executionId)
        : undefined;
    // Older releases sent during the check and kept a receipt with it.
    const receipts = execution?.notifications.filter(
      ({ group, state }) =>
        (group ?? '') === (finding.group ?? '') && state === finding.state,
    );
    if (receipts?.length)
      return receipts.some(({ status }) => status === 'acknowledged')
        ? 'Notification acknowledged'
        : 'Notification not acknowledged';
    if (finding.fired) return 'This check wrote a message about it';
    if (!problem) return null;
    if (finding.fired == null)
      return 'An earlier check wrote a message about it';
    return execution
      ? 'No message about it'
      : 'It is not known whether there was a message about it';
  };
  const status = (finding: DetectionFinding) => {
    const text = notificationStatus(finding);
    return text && <Text size="xs">{text}</Text>;
  };
  return (
    <Stack gap="md">
      <DeliveryList id={id} />
      <Text fw={600}>Evaluated findings</Text>
      <Text size="xs" c="dimmed">
        Up to 100 recent findings. They say what a check found, and the messages
        above say what was sent. Query errors and insufficient data do not prove
        no matches.
      </Text>
      <RuleTimeBasis findings={findings.data} />
      <UncheckedLogs findings={findings.data} />
      <MissedPeriods gaps={gaps.data} />
      {findings.error ? (
        <Alert variant="danger" title="Could not load findings">
          Retry when the server is available.
        </Alert>
      ) : findings.isLoading ? (
        <Loader aria-label="Loading findings" />
      ) : !findings.data?.length ? (
        <Text>No evaluated findings yet</Text>
      ) : (
        findings.data.map(finding => (
          <Paper withBorder p="sm" key={finding._id}>
            <Stack gap="xs">
              <Group>
                <Badge>
                  {finding.state === 'INSUFFICIENT_DATA'
                    ? 'Insufficient data'
                    : finding.state}
                </Badge>
                <Text size="sm">
                  {new Date(finding.createdAt).toLocaleString()} · rule version{' '}
                  {finding.ruleVersion}
                </Text>
              </Group>
              <Text size="sm">
                {finding.group || 'All events'}
                {/* A late check covers many windows, so it has no one value. */}
                {!finding.gap &&
                  ` · value ${
                    finding.state === 'ERROR' ||
                    finding.state === 'INSUFFICIENT_DATA'
                      ? 'unavailable'
                      : (finding.lastValues?.at(-1)?.count ?? 'unavailable')
                  }`}
              </Text>
              <FindingTimes finding={finding} />
              {status(finding)}
              {finding.errors?.map(error => (
                <Text size="xs" c="red" key={`${error.type}-${error.message}`}>
                  {error.message}
                </Text>
              ))}
              {finding.analytics && (
                <Text size="xs" c="dimmed">
                  Query {finding.analytics.queryDurationMs ?? 'unavailable'} ms
                  · backfilled windows{' '}
                  {finding.analytics.backfilledBuckets ?? 0}
                </Text>
              )}
              {canInvestigate && (
                <AddFindingToCase
                  alertId={id}
                  alertHistoryId={finding._id}
                  name={name}
                  canEdit
                />
              )}
            </Stack>
          </Paper>
        ))
      )}
      <Text fw={600}>Checks</Text>
      <Text size="xs" c="dimmed">
        Up to 50 recent checks. A check of an older release whose message may
        have arrived is held for review and is never sent again.
      </Text>
      {executions.error ? (
        <Alert variant="danger" title="Could not load executions">
          Retry when the server is available.
        </Alert>
      ) : executions.isLoading ? (
        <Loader aria-label="Loading executions" />
      ) : !executions.data?.length ? (
        <Text>No executions yet</Text>
      ) : (
        executions.data.map(execution => (
          <ExecutionReview
            key={`${execution._id}-${execution.version}`}
            execution={execution}
            id={id}
            canEdit={canEdit}
          />
        ))
      )}
    </Stack>
  );
}
