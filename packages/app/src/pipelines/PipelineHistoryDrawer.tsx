import { useState } from 'react';
import {
  Alert,
  Button,
  Code,
  Drawer,
  Group,
  Modal,
  ScrollArea,
  Stack,
  Table,
  Text,
  Textarea,
} from '@mantine/core';

import type {
  Pipeline,
  PipelineHistoryEntry,
  PipelineLifecycleSelection,
  PipelineSecret,
  PipelineUiError,
} from './types';

type Props = {
  pipeline: Pipeline | null;
  history: PipelineHistoryEntry[];
  secrets: PipelineSecret[];
  opened: boolean;
  position: 'right' | 'bottom';
  onClose: () => void;
  onRefresh: () => Promise<unknown>;
  onRollback: (
    id: string,
    input: { expectedVersion: number; targetVersion: number; reason: string },
  ) => Promise<Pipeline | PipelineLifecycleSelection>;
};

const boundedSnapshot = (value: unknown) => {
  const text = JSON.stringify(value, null, 2);
  return text.length > 4_096 ? `${text.slice(0, 4_096)}\n… bounded` : text;
};

const uiError = (error: unknown): Partial<PipelineUiError> =>
  error != null && typeof error === 'object' ? error : {};

export default function PipelineHistoryDrawer({
  pipeline,
  history,
  secrets,
  opened,
  position,
  onClose,
  onRefresh,
  onRollback,
}: Props) {
  const [target, setTarget] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [failure, setFailure] = useState(false);
  const [refusal, setRefusal] = useState<string>();

  const rollback = async () => {
    if (pipeline == null || target == null) return;
    setBusy(true);
    setConflict(false);
    setReviewed(false);
    setFailure(false);
    setRefusal(undefined);
    try {
      await onRollback(pipeline.id, {
        expectedVersion: pipeline.version,
        targetVersion: target,
        reason,
      });
      setTarget(null);
      setReason('');
    } catch (error) {
      const { status, reason: cause, message } = uiError(error);
      if (cause === 'phase8-drain-required') {
        setTarget(null);
        setRefusal(message);
      } else if (status === 409) {
        setTarget(null);
        setConflict(true);
      } else setFailure(true);
    } finally {
      setBusy(false);
    }
  };

  const reviewLatest = async () => {
    await onRefresh();
    setReviewed(true);
    setTarget(null);
  };

  return (
    <>
      <Drawer
        opened={opened}
        onClose={onClose}
        title="Pipeline history"
        position={position}
        size={position === 'bottom' ? '92%' : 'min(760px, 100vw)'}
        trapFocus
        returnFocus
        closeOnEscape
        closeButtonProps={{ 'aria-label': 'Close pipeline history' }}
      >
        <Stack gap="md">
          {conflict && (
            <Alert
              variant="warning"
              title="Version conflict"
              role="alert"
              aria-label="Version conflict"
            >
              The pipeline changed. You must refetch, review, and reconfirm; the
              rollback was not retried automatically.
              <Button variant="secondary" mt="sm" onClick={reviewLatest}>
                Review latest version
              </Button>
            </Alert>
          )}
          {refusal != null && (
            <Alert
              variant="danger"
              title="This version was not restored"
              role="alert"
              aria-label="This version was not restored"
            >
              {refusal}
            </Alert>
          )}
          {reviewed && (
            <Alert variant="info" title="Reconfirmation required" role="status">
              Select the historical version again after reviewing the refreshed
              pipeline.
            </Alert>
          )}
          {failure && (
            <Alert variant="danger" title="Rollback failed" role="alert">
              No new version was accepted.
            </Alert>
          )}
          {secrets.length > 0 && (
            <section aria-labelledby="history-fingerprints-title">
              <Text
                component="h2"
                id="history-fingerprints-title"
                fw={600}
                size="sm"
              >
                Managed-secret key fingerprints
              </Text>
              {secrets.map(secret => (
                <Group key={secret.id} justify="space-between" wrap="nowrap">
                  <Code>{secret.keyFingerprint}</Code>
                  <Button
                    variant="secondary"
                    size="compact-xs"
                    aria-label={`Copy ${secret.name} key fingerprint`}
                    onClick={() =>
                      navigator.clipboard?.writeText(secret.keyFingerprint)
                    }
                  >
                    Copy
                  </Button>
                </Group>
              ))}
            </section>
          )}
          <ScrollArea type="auto">
            <Table.ScrollContainer minWidth={720} type="native">
              <Table striped highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th scope="col">Version</Table.Th>
                    <Table.Th scope="col">Actor and time</Table.Th>
                    <Table.Th scope="col">Bounded before/after</Table.Th>
                    <Table.Th scope="col">Action</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {history.map(entry => (
                    <Table.Tr key={entry.id}>
                      <Table.Td>{entry.version}</Table.Td>
                      <Table.Td>
                        <Text size="sm">{entry.actor.email}</Text>
                        <Text size="xs">{entry.at}</Text>
                        <Text size="xs">
                          {entry.reason ?? 'No reason recorded'}
                        </Text>
                      </Table.Td>
                      <Table.Td>
                        <Code block>{boundedSnapshot(entry.before)}</Code>
                        <Code block mt="xs">
                          {boundedSnapshot(entry.after)}
                        </Code>
                      </Table.Td>
                      <Table.Td>
                        <Button
                          variant="danger"
                          size="compact-xs"
                          disabled={entry.version === pipeline?.version}
                          onClick={() => setTarget(entry.version)}
                        >
                          Roll back to version {entry.version}
                        </Button>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </ScrollArea>
        </Stack>
      </Drawer>
      <Modal
        opened={target != null}
        onClose={() => setTarget(null)}
        title={`Roll back to version ${target ?? ''}`}
        centered
        trapFocus
        returnFocus
        closeOnEscape
      >
        <Stack gap="sm">
          <Alert variant="warning" title="Creates a new immutable version">
            The selected snapshot is restored through the guarded mutation path.
            Existing history is retained.
          </Alert>
          <Textarea
            label="Rollback reason"
            value={reason}
            maxLength={512}
            onChange={event => setReason(event.currentTarget.value)}
          />
          <Button
            variant="danger"
            disabled={reason.trim() === ''}
            loading={busy}
            onClick={rollback}
          >
            Confirm rollback from version {pipeline?.version}
          </Button>
        </Stack>
      </Modal>
    </>
  );
}
