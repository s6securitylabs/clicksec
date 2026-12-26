import { useState } from 'react';
import type { ClickSecSourceTable } from '@hyperdx/common-utils/dist/clickhouse/clicksecExactRead';
import {
  Alert,
  Anchor,
  Button,
  Group,
  Modal,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';

import { useAttachCaseEvidence, useCases, useCreateCase } from '@/cases/api';
import { evidenceIdentity, searchContextFromUrl } from '@/cases/searchLinks';
import { usePermissions } from '@/usePermissions';

/** Events stay in telemetry storage; this action sends identity and query context. */
type AddToCaseProps = {
  sourceId: string;
  row: Record<string, unknown>;
  from?: ClickSecSourceTable;
  canEdit?: boolean;
};

/** Unstamped rows retain their explanatory disabled state without opening
 * metadata queries. Admitted rows obtain role permissions from the session. */
export function AuthorizedAddToCase(props: AddToCaseProps) {
  return evidenceIdentity(props.row, props.from) ? (
    <PermissionedAddToCase {...props} />
  ) : (
    <AddToCase {...props} />
  );
}
function PermissionedAddToCase(props: AddToCaseProps) {
  const permissions = usePermissions();
  return (
    <AddToCase
      {...props}
      canEdit={
        props.canEdit !== false && permissions.can('investigation:write')
      }
    />
  );
}

export function AddToCase(props: AddToCaseProps) {
  if (props.canEdit === false) return null;
  const id = evidenceIdentity(props.row, props.from);
  return id ? (
    <AddStampedToCase {...props} eventId={id} />
  ) : (
    <Stack gap="xs" mt="xs">
      <Button variant="secondary" size="compact-xs" disabled>
        Add to investigation
      </Button>
      <Text size="xs" c="dimmed">
        This event has no stable evidence identity. Unstamped legacy events
        cannot be added.
      </Text>
    </Stack>
  );
}

function AddStampedToCase({
  sourceId,
  row,
  eventId,
  canEdit = true,
}: AddToCaseProps & { eventId: string }) {
  const [opened, setOpened] = useState(false);
  const [caseId, setCaseId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [savedCase, setSavedCase] = useState<string>();
  const cases = useCases();
  const create = useCreateCase();
  const attach = useAttachCaseEvidence();
  const add = (selectedCase: string) => {
    if (!eventId || !canEdit) return;
    const timestamp = row.Timestamp;
    const at =
      typeof timestamp === 'string' ? new Date(timestamp).getTime() : NaN;
    attach.mutate(
      {
        caseId: selectedCase,
        sourceId,
        eventId,
        note,
        searchContext: searchContextFromUrl(window.location.search),
        ...(Number.isFinite(at) && { observedAt: new Date(at).toISOString() }),
      },
      {
        onSuccess: () => {
          setSavedCase(selectedCase);
          setOpened(false);
        },
      },
    );
  };
  if (!canEdit) return null;
  return (
    <>
      <Group gap="xs" mt="xs">
        <Button
          variant="secondary"
          size="compact-xs"
          disabled={!eventId}
          onClick={() => setOpened(true)}
        >
          Add to investigation
        </Button>
        {savedCase && (
          <Anchor size="xs" href={`/cases/${savedCase}`}>
            View investigation
          </Anchor>
        )}
      </Group>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title="Add event to investigation"
      >
        <Stack gap="sm">
          {cases.error != null && (
            <Alert variant="danger" title="Could not load investigations">
              Retry when the server is available.
            </Alert>
          )}
          <Select
            label="Existing investigation"
            value={caseId}
            onChange={setCaseId}
            data={(cases.data ?? []).map(c => ({
              value: c._id,
              label: c.name,
            }))}
            disabled={cases.isLoading || cases.error != null}
            searchable
            clearable
          />
          <Textarea
            label="Evidence note"
            value={note}
            onChange={e => setNote(e.currentTarget.value)}
            maxLength={2048}
          />
          <Button
            variant="primary"
            disabled={!caseId}
            loading={attach.isPending}
            onClick={() => {
              if (caseId) add(caseId);
            }}
          >
            Add event
          </Button>
          <TextInput
            label="New case name"
            value={name}
            onChange={e => setName(e.currentTarget.value)}
            maxLength={512}
          />
          <Button
            variant="secondary"
            disabled={!name.trim()}
            loading={create.isPending || attach.isPending}
            onClick={() =>
              create.mutate(
                { name: name.trim() },
                {
                  onSuccess: result => {
                    setCaseId(result.data._id);
                    setName('');
                    add(result.data._id);
                  },
                },
              )
            }
          >
            Create case and add event
          </Button>
          {(create.error ?? attach.error) != null && (
            <Alert variant="danger" title="Could not add this event">
              Your note is kept. If a case was created, select it above and
              retry adding the event.
            </Alert>
          )}
        </Stack>
      </Modal>
    </>
  );
}
