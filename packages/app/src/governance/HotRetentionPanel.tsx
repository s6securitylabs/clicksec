import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Loader,
  Modal,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import EmptyState from '@/components/EmptyState';
import { retentionActionError } from '@/governance/retentionActionErrors';
import {
  isRetentionTerminal,
  useRetentionAccess,
  useRetentionCommands,
  useRetentionJobs,
} from '@/governance/retentionApi';
import RetentionJobProgress from '@/governance/RetentionJobProgress';
import type { StoragePolicy } from '@/governance/storageApi';

type Confirmation = { scope: string; expectedVersion: number } & (
  | { kind: 'run'; retentionDays: number }
  | { kind: 'reconcile' | 'cancel'; jobId: string }
);
export default function HotRetentionPanel({
  active,
  policy,
}: {
  active: boolean;
  policy: StoragePolicy;
}) {
  const access = useRetentionAccess();
  const jobs = useRetentionJobs(active && access.allowed);
  const scope = JSON.stringify(access.key);
  if (!access.allowed)
    return (
      <Text>
        Administrator or owner access is required to run hot retention.
      </Text>
    );
  if (!active) return null;
  return (
    <RetentionControls
      key={scope}
      active={active}
      policy={policy}
      scope={scope}
      jobs={jobs}
    />
  );
}
function RetentionControls({
  active,
  policy,
  scope,
  jobs,
}: {
  active: boolean;
  policy: StoragePolicy;
  scope: string;
  jobs: ReturnType<typeof useRetentionJobs>;
}) {
  const commands = useRetentionCommands();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<{ scope: string; message: string }>();
  const current = confirmation?.scope === scope ? confirmation : undefined;
  const currentFailure = failure?.scope === scope ? failure : undefined;
  const busy =
    commands.run.isPending ||
    commands.reconcile.isPending ||
    commands.cancel.isPending;
  const blocked =
    policy.holds.length > 0 ||
    !!policy.mutation ||
    jobs.data?.jobs.some(job => !isRetentionTerminal(job.status));
  const selectedJobId =
    current && current.kind !== 'run' ? current.jobId : undefined;
  const unresolved = jobs.data?.jobs.some(
    job =>
      job.jobId === selectedJobId && job.status === 'reconciliation-required',
  );
  return (
    <Stack>
      <Text fw={600}>Hot retention jobs</Text>
      <Text size="sm">
        Remove eligible hot data using server storage receipt times. Archived
        originals remain retained.
      </Text>
      <Button
        variant="secondary"
        disabled={jobs.isFetching || busy}
        onClick={() => {
          void jobs
            .refetch()
            .then(result => {
              if (!result.isError) setFailure(undefined);
            })
            .catch(() => undefined);
        }}
      >
        Refresh jobs
      </Button>
      {jobs.isLoading && (
        <Group>
          <Loader size="sm" />
          <Text>Loading retention jobs…</Text>
        </Group>
      )}
      {jobs.isError && (
        <Alert
          variant="danger"
          role="alert"
          title="Could not load retention jobs"
        >
          Check your access and service connection, then refresh jobs.
        </Alert>
      )}
      {currentFailure && (
        <Alert variant="danger" role="alert" title="Review retention outcome">
          {currentFailure.message}
        </Alert>
      )}
      {(policy.holds.length > 0 || policy.mutation) && (
        <Alert variant="warning" title="Hot retention is blocked">
          {policy.holds.length > 0
            ? 'A legal hold protects the original evidence. Release the hold before running hot retention.'
            : 'A storage operation is in flight. Reconcile its receipt before running hot retention.'}
        </Alert>
      )}
      <Button
        variant="danger"
        disabled={
          !active ||
          !jobs.data ||
          jobs.isError ||
          jobs.isFetching ||
          busy ||
          !!blocked ||
          !!currentFailure
        }
        onClick={() => {
          setConfirmation({
            kind: 'run',
            scope,
            expectedVersion: policy.version,
            retentionDays: policy.hotRetentionDays,
          });
          setReason('');
        }}
      >
        Run hot retention
      </Button>
      {!jobs.isError && jobs.data?.jobs.length === 0 && (
        <EmptyState
          title="No hot retention jobs"
          description="Run the reviewed retention policy to create a durable storage receipt."
        />
      )}
      {!jobs.isError &&
        jobs.data?.jobs.map(job => (
          <RetentionJobProgress
            key={job.jobId}
            job={job}
            busy={busy || !active || !!currentFailure || jobs.isFetching}
            onReconcile={() => {
              setConfirmation({
                kind: 'reconcile',
                scope,
                expectedVersion: job.version,
                jobId: job.jobId,
              });
              setReason('');
            }}
            onCancel={() => {
              setConfirmation({
                kind: 'cancel',
                scope,
                expectedVersion: job.version,
                jobId: job.jobId,
              });
              setReason('');
            }}
          />
        ))}
      <Modal
        opened={!!current}
        title={
          current?.kind === 'cancel'
            ? 'Cancel hot retention job'
            : current?.kind === 'reconcile'
              ? 'Reconcile hot retention'
              : 'Run hot retention'
        }
        onClose={() => {
          if (!busy) setConfirmation(undefined);
        }}
      >
        <Stack>
          <Text>
            {current?.kind === 'cancel'
              ? 'Stop this job after the server verifies that every original submitted request is expired and drained. Data already removed stays removed. Archived originals remain retained.'
              : current?.kind === 'run'
                ? `Remove hot data received more than ${current.retentionDays} days ago, using the storage receipt cutoff. Archived originals remain retained.`
                : 'Check the existing storage receipts and record the observed outcome. This action does not blindly retry a submission.'}
          </Text>
          <TextInput
            label="Retention action reason"
            value={reason}
            maxLength={500}
            onChange={event => setReason(event.currentTarget.value)}
          />
          <Button
            variant={current?.kind === 'reconcile' ? 'primary' : 'danger'}
            disabled={
              !active ||
              !reason.trim() ||
              busy ||
              jobs.isError ||
              !jobs.data ||
              jobs.isFetching ||
              (current?.kind === 'run' ? !!blocked : !unresolved)
            }
            loading={busy}
            onClick={() => {
              if (current) {
                const intent = {
                  expectedVersion: current.expectedVersion,
                  reason: reason.trim(),
                };
                const request =
                  current.kind === 'run'
                    ? commands.run.mutateAsync(intent)
                    : current.kind === 'cancel'
                      ? commands.cancel.mutateAsync({
                          ...intent,
                          jobId: current.jobId,
                        })
                      : commands.reconcile.mutateAsync({
                          ...intent,
                          jobId: current.jobId,
                        });
                void request
                  .then(() => setConfirmation(undefined))
                  .catch(error => {
                    setFailure({
                      scope,
                      message: retentionActionError(error, current.kind),
                    });
                    setConfirmation(undefined);
                  });
              }
            }}
          >
            {current?.kind === 'cancel'
              ? 'Confirm cancellation'
              : current?.kind === 'reconcile'
                ? 'Confirm reconciliation'
                : 'Confirm hot retention'}
          </Button>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => setConfirmation(undefined)}
          >
            Cancel
          </Button>
        </Stack>
      </Modal>
    </Stack>
  );
}
