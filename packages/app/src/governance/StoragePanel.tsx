import { useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Group,
  Loader,
  Modal,
  Stack,
  Table,
  Text,
  TextInput,
} from '@mantine/core';

import ArchiveExpiryPanel from '@/governance/ArchiveExpiryPanel';
import HotRetentionPanel from '@/governance/HotRetentionPanel';
import RetentionForm from '@/governance/RetentionForm';
import {
  useStoragePolicy,
  useStoragePolicyMutations,
} from '@/governance/storageApi';
import { usePermissions } from '@/usePermissions';

export default function StoragePanel({ active }: { active: boolean }) {
  const permissions = usePermissions();
  const allowed = permissions.can('governance:manage');
  const policy = useStoragePolicy(active && allowed);
  const commands = useStoragePolicyMutations();
  const [holdReason, setHoldReason] = useState('');
  const [releaseId, setReleaseId] = useState<string>();
  const [releaseReason, setReleaseReason] = useState('');
  const busy =
    commands.update.isPending ||
    commands.hold.isPending ||
    commands.release.isPending;
  if (!allowed)
    return (
      <Text>
        Administrator or owner access is required to manage storage policy.
      </Text>
    );
  return (
    <Stack>
      <Text>
        Retention uses the time data entered storage. A legal hold protects
        original evidence across supported storage operations; held data remains
        readable and restorable.
      </Text>
      <Group>
        <Button
          variant="secondary"
          disabled={policy.isFetching || busy}
          onClick={() => void policy.refetch()}
        >
          Refresh policy
        </Button>
        {policy.data && <Badge>Version {policy.data.version}</Badge>}
      </Group>
      {policy.isLoading && (
        <Group>
          <Loader size="sm" />
          <Text>Loading storage policy…</Text>
        </Group>
      )}
      {policy.isError && (
        <Alert
          variant="danger"
          role="alert"
          title="Could not load storage policy"
        >
          Check your access and service connection.
          <Button variant="secondary" onClick={() => void policy.refetch()}>
            Retry
          </Button>
        </Alert>
      )}
      {!policy.isError && policy.data && (
        <>
          {policy.data.mutation && (
            <Alert
              variant="warning"
              title="Storage operation requires reconciliation"
            >
              Policy changes and holds remain unavailable while this storage
              receipt is in flight.
            </Alert>
          )}
          <RetentionForm
            key={policy.data.version}
            policy={policy.data}
            update={commands.update}
            busy={busy || !!policy.data.mutation}
          />
          <HotRetentionPanel active={active} policy={policy.data} />
          <ArchiveExpiryPanel active={active} policy={policy.data} />
          <Text fw={600}>Legal holds</Text>
          {policy.data.holds.length === 0 ? (
            <Text>No legal holds</Text>
          ) : (
            <Table.ScrollContainer minWidth={560}>
              <Table>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>Reason</Table.Th>
                    <Table.Th>Created</Table.Th>
                    <Table.Th>Action</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {policy.data.holds.map(hold => (
                    <Table.Tr key={hold.id}>
                      <Table.Td>{hold.reason}</Table.Td>
                      <Table.Td>
                        {new Date(hold.createdAt).toLocaleString()}
                      </Table.Td>
                      <Table.Td>
                        <Button
                          variant="danger"
                          disabled={busy || !!policy.data?.mutation}
                          onClick={() => {
                            setReleaseId(hold.id);
                            setReleaseReason('');
                            commands.release.reset();
                          }}
                        >
                          Release hold
                        </Button>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          )}
          <TextInput
            label="New legal hold reason"
            description="Describe the evidence to preserve. Keep credentials out of reasons."
            maxLength={500}
            value={holdReason}
            onChange={event => setHoldReason(event.currentTarget.value)}
          />
          {commands.hold.isError && (
            <Alert
              variant="danger"
              role="alert"
              title="Could not create legal hold"
            >
              The service must observe physical storage protection and the
              current policy version. Refresh and resolve storage protection
              before retrying.
            </Alert>
          )}
          <Button
            variant="primary"
            loading={commands.hold.isPending}
            disabled={busy || !!policy.data.mutation || !holdReason.trim()}
            onClick={() => {
              if (policy.data)
                void commands.hold
                  .mutateAsync({
                    expectedVersion: policy.data.version,
                    reason: holdReason.trim(),
                  })
                  .then(() => setHoldReason(''))
                  .catch(() => undefined);
            }}
          >
            Create legal hold
          </Button>
          <Modal
            opened={!!releaseId}
            onClose={() => {
              if (!busy) setReleaseId(undefined);
            }}
            title="Release legal hold"
          >
            <Stack>
              <Text>
                Releasing this hold allows eligible evidence to expire when no
                other hold protects it.
              </Text>
              <TextInput
                label="Hold release reason"
                maxLength={500}
                value={releaseReason}
                onChange={event => setReleaseReason(event.currentTarget.value)}
              />
              {commands.release.isError && (
                <Alert
                  variant="danger"
                  role="alert"
                  title="Could not release hold"
                >
                  Refresh and review the hold and policy version before
                  retrying.
                </Alert>
              )}
              <Button
                variant="danger"
                loading={commands.release.isPending}
                disabled={busy || !releaseReason.trim()}
                onClick={() => {
                  if (releaseId && policy.data)
                    void commands.release
                      .mutateAsync({
                        holdId: releaseId,
                        expectedVersion: policy.data.version,
                        reason: releaseReason.trim(),
                      })
                      .then(() => setReleaseId(undefined))
                      .catch(() => undefined);
                }}
              >
                Confirm release
              </Button>
            </Stack>
          </Modal>
        </>
      )}
    </Stack>
  );
}
