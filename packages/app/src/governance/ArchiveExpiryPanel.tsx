import { useState } from 'react';
import { Alert, Button, Group, Loader, Stack, Text } from '@mantine/core';

import EmptyState from '@/components/EmptyState';
import { archiveExpiryActionError } from '@/governance/archiveExpiryActionError';
import {
  useArchiveExpiryAccess,
  useArchiveExpiryCandidates,
  useArchiveExpiryCommands,
  useArchiveExpiryJobs,
} from '@/governance/archiveExpiryApi';
import ArchiveExpiryCandidates from '@/governance/ArchiveExpiryCandidates';
import ArchiveExpiryConfirmation from '@/governance/ArchiveExpiryConfirmation';
import type { ArchiveExpiryCandidate } from '@/governance/archiveExpiryContract';
import ArchiveExpiryJobProgress from '@/governance/ArchiveExpiryJobProgress';
import type { StoragePolicy } from '@/governance/storageApi';

type Confirmation = { expectedVersion: number } & (
  | { kind: 'run'; archive: ArchiveExpiryCandidate; retentionDays: number }
  | { kind: 'reconcile'; jobId: string }
);
export default function ArchiveExpiryPanel({
  active,
  policy,
}: {
  active: boolean;
  policy: StoragePolicy;
}) {
  const access = useArchiveExpiryAccess();
  const archives = useArchiveExpiryCandidates(active && access.allowed);
  const jobs = useArchiveExpiryJobs(active && access.allowed);
  if (!access.allowed)
    return (
      <Text>
        {access.denied
          ? 'Your access changed. Check your current role and sign in again to review archive expiry.'
          : 'Administrator or owner access is required to expire archives.'}
      </Text>
    );
  if (!active) return null;
  return (
    <ArchiveExpiryControls
      key={JSON.stringify(access.key)}
      policy={policy}
      archives={archives}
      jobs={jobs}
    />
  );
}
function ArchiveExpiryControls({
  policy,
  archives,
  jobs,
}: {
  policy: StoragePolicy;
  archives: ReturnType<typeof useArchiveExpiryCandidates>;
  jobs: ReturnType<typeof useArchiveExpiryJobs>;
}) {
  const commands = useArchiveExpiryCommands();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<string>();
  const busy = commands.run.isPending || commands.reconcile.isPending;
  const fetching = archives.isFetching || jobs.isFetching;
  const readError = archives.isError || jobs.isError;
  const protectedStorage = policy.holds.length > 0 || !!policy.mutation;
  const pending = jobs.data?.jobs.some(job => job.status !== 'complete');
  const blocked =
    protectedStorage ||
    pending ||
    !archives.data ||
    !jobs.data ||
    readError ||
    fetching ||
    busy ||
    !!failure;
  const currentAvailable =
    confirmation?.kind === 'run' &&
    archives.data?.archives.some(
      archive =>
        archive.manifestId === confirmation.archive.manifestId &&
        archive.pipelineId === confirmation.archive.pipelineId &&
        archive.status === 'available',
    );
  const currentUncertain =
    confirmation?.kind === 'reconcile' &&
    jobs.data?.jobs.some(
      job =>
        job.jobId === confirmation.jobId &&
        job.version === confirmation.expectedVersion &&
        job.status === 'reconciliation-required',
    );
  const choose = (value: Confirmation) => {
    setConfirmation(value);
    setReason('');
  };
  return (
    <Stack>
      <Text fw={600}>Archive expiry</Text>
      <Text size="sm">
        Storage age is checked against the original storage version when you
        submit. Export time does not establish eligibility. Expiry permanently
        removes the admitted original versions.
      </Text>
      <Button
        variant="secondary"
        disabled={busy || fetching}
        onClick={() => {
          void Promise.all([archives.refetch(), jobs.refetch()])
            .then(results => {
              if (results.every(result => !result.isError))
                setFailure(undefined);
            })
            .catch(() => undefined);
        }}
      >
        Refresh archives and jobs
      </Button>
      {(archives.isLoading || jobs.isLoading) && (
        <Group>
          <Loader size="sm" />
          <Text>Loading archives and expiry jobs…</Text>
        </Group>
      )}
      {readError && (
        <Alert
          variant="danger"
          role="alert"
          title="Could not load archive expiry"
        >
          Check your access and service connection, then refresh archives and
          jobs.
        </Alert>
      )}
      {failure && (
        <Alert
          variant="danger"
          role="alert"
          title="Review archive expiry outcome"
        >
          {failure}
        </Alert>
      )}
      {protectedStorage && (
        <Alert variant="warning" title="Archive expiry is blocked">
          {policy.holds.length
            ? 'A legal hold protects original evidence. Review the hold before requesting expiry.'
            : 'A storage operation is in flight. Reconcile its receipt before requesting expiry.'}
        </Alert>
      )}
      {!readError && archives.data?.archives.length === 0 && (
        <EmptyState
          title="No retained archives"
          description="Immutable archives appear here after a supported export completes."
        />
      )}
      {!readError && !!archives.data?.archives.length && (
        <ArchiveExpiryCandidates
          archives={archives.data.archives}
          blocked={!!blocked}
          onSelect={archive =>
            choose({
              kind: 'run',
              archive,
              expectedVersion: policy.version,
              retentionDays: policy.archiveRetentionDays,
            })
          }
        />
      )}
      {!readError &&
        jobs.data?.jobs.map(job => (
          <ArchiveExpiryJobProgress
            key={job.jobId}
            job={job}
            busy={busy || fetching || !!failure}
            onReconcile={() =>
              choose({
                kind: 'reconcile',
                jobId: job.jobId,
                expectedVersion: job.version,
              })
            }
          />
        ))}
      <ArchiveExpiryConfirmation
        opened={!!confirmation}
        reconcile={confirmation?.kind === 'reconcile'}
        retentionDays={
          confirmation?.kind === 'run' ? confirmation.retentionDays : undefined
        }
        reason={reason}
        busy={busy}
        disabled={
          busy ||
          fetching ||
          readError ||
          !reason.trim() ||
          !!failure ||
          (confirmation?.kind === 'run'
            ? !!blocked || !currentAvailable
            : !currentUncertain)
        }
        onClose={() => {
          if (!busy) setConfirmation(undefined);
        }}
        onReason={setReason}
        onSubmit={() => {
          if (!confirmation) return;
          const action =
            confirmation.kind === 'run'
              ? commands.run.mutateAsync({
                  pipelineId: confirmation.archive.pipelineId,
                  manifestId: confirmation.archive.manifestId,
                  expectedVersion: confirmation.expectedVersion,
                  reason: reason.trim(),
                })
              : commands.reconcile.mutateAsync({
                  jobId: confirmation.jobId,
                  expectedVersion: confirmation.expectedVersion,
                  reason: reason.trim(),
                });
          void action
            .then(() => {
              setConfirmation(undefined);
              setReason('');
            })
            .catch(async error => {
              setFailure(await archiveExpiryActionError(error));
              setConfirmation(undefined);
            });
        }}
      />
    </Stack>
  );
}
