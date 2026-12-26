import { useState } from 'react';
import {
  Alert,
  Anchor,
  Button,
  Group,
  Modal,
  Select,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';

import { useAttachCaseFinding, useCases, useCreateCase } from '@/cases/api';
import { useCaseCapabilities } from '@/cases/useCaseCapabilities';

type Props = {
  alertId: string;
  alertHistoryId?: string;
  name: string;
  from?: number;
  to?: number;
  canEdit?: boolean;
  /** Show only "Investigate", where the row already says what it is about. */
  shortLabel?: boolean;
};

export function AddFindingToCase(props: Props) {
  const capability = useCaseCapabilities();
  if (!capability.available || (!capability.full && !props.alertHistoryId))
    return null;
  if (props.canEdit === false) return null;
  if (
    !props.alertHistoryId &&
    (props.from == null ||
      props.to == null ||
      !Number.isSafeInteger(props.from) ||
      !Number.isSafeInteger(props.to) ||
      props.to <= props.from ||
      props.to - props.from > 31 * 86400000)
  )
    return null;
  return <FindingCasePicker {...props} />;
}

function FindingCasePicker({
  alertId,
  alertHistoryId,
  name: findingName,
  from,
  to,
  shortLabel = false,
}: Props) {
  const capability = useCaseCapabilities();
  const [opened, setOpened] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState(findingName);
  const [saved, setSaved] = useState<string>();
  const cases = useCases();
  const create = useCreateCase();
  const attach = useAttachCaseFinding();
  const save = (caseId: string) => {
    const input = alertHistoryId
      ? { caseId, alertHistoryId }
      : from != null && to != null
        ? { caseId, alertId, from, to }
        : undefined;
    if (!input) return;
    attach.mutate(input, {
      onSuccess: () => {
        setSaved(caseId);
        setOpened(false);
      },
    });
  };
  const pending = create.isPending || attach.isPending;
  return (
    <>
      <Button
        variant="secondary"
        size="compact-xs"
        onClick={() => setOpened(true)}
        aria-label={shortLabel ? 'Investigate finding' : undefined}
      >
        {shortLabel ? 'Investigate' : 'Investigate finding'}
      </Button>
      {saved && (
        <Anchor href={`/cases/${saved}`} size="xs">
          Open investigation
        </Anchor>
      )}
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title="Investigate finding"
      >
        <Stack gap="sm">
          <Text size="sm">
            {alertHistoryId
              ? 'Save this evaluated finding and its original rule, source and query window to a case.'
              : 'Save the current rule configuration and related query window to a case.'}{' '}
            {capability.full &&
              'Add individual events from its related search.'}
          </Text>
          <Select
            label="Existing case"
            data={(cases.data ?? []).map(item => ({
              value: item._id,
              label: item.name,
            }))}
            value={selected}
            onChange={setSelected}
            searchable
            disabled={cases.isLoading || pending}
          />
          <Button
            variant="primary"
            disabled={!selected || pending}
            onClick={() => selected && save(selected)}
          >
            Add finding to selected case
          </Button>
          <TextInput
            label="New case name"
            value={name}
            maxLength={512}
            onChange={event => setName(event.currentTarget.value)}
          />
          <Group>
            <Button
              variant="secondary"
              disabled={!name.trim() || pending}
              onClick={() =>
                create.mutate(
                  { name: name.trim() },
                  {
                    onSuccess: result => {
                      setSelected(result.data._id);
                      save(result.data._id);
                    },
                  },
                )
              }
            >
              Create case and add finding
            </Button>
          </Group>
          {(cases.error || create.error || attach.error) && (
            <Alert variant="danger" title="Could not save finding">
              {attach.error instanceof Error
                ? attach.error.message
                : 'Your selection is kept. Try again when the server is available.'}
            </Alert>
          )}
        </Stack>
      </Modal>
    </>
  );
}
