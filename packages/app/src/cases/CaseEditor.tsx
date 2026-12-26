import { useState } from 'react';
import {
  Alert,
  Button,
  Group,
  Select,
  Stack,
  Textarea,
  TextInput,
} from '@mantine/core';

import { type CaseStatus, type CaseSummary, useUpdateCase } from '@/cases/api';

import { CASE_STATUS_LABELS, CASE_STATUSES, isCaseStatus } from './caseStatus';

export function CaseEditor({
  caseDoc,
  onSaved,
  onCancel,
}: {
  caseDoc: CaseSummary;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(caseDoc.name);
  const [summary, setSummary] = useState(caseDoc.summary ?? '');
  const [status, setStatus] = useState<CaseStatus>(caseDoc.status);
  const update = useUpdateCase(caseDoc._id);
  return (
    <form
      onSubmit={event => {
        event.preventDefault();
        if (!name.trim()) return;
        update.mutate(
          { name: name.trim(), summary: summary || null, status },
          { onSuccess: onSaved },
        );
      }}
    >
      <Stack gap="sm">
        <TextInput
          label="Name"
          value={name}
          maxLength={512}
          onChange={e => setName(e.currentTarget.value)}
          data-autofocus
        />
        <Select
          label="Status"
          value={status}
          data={CASE_STATUSES.map(value => ({
            value,
            label: CASE_STATUS_LABELS[value],
          }))}
          allowDeselect={false}
          onChange={value => {
            if (isCaseStatus(value)) setStatus(value);
          }}
        />
        <Textarea
          label="Summary"
          value={summary}
          onChange={e => setSummary(e.currentTarget.value)}
          maxLength={8192}
          autosize
          minRows={4}
          maxRows={14}
        />
        {update.error != null && (
          <Alert variant="danger" title="Could not save investigation">
            Your edits are kept. Try again when the server is available.
          </Alert>
        )}
        <Group justify="flex-end">
          <Button variant="subtle" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={update.isPending}
            disabled={!name.trim()}
          >
            Save investigation
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
