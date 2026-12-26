import { useState } from 'react';
import {
  Alert,
  Anchor,
  Button,
  Select,
  Stack,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';

import type { CaseEvidenceInput } from '@/cases/api';

type SourceChoice = {
  id: string;
  name: string;
  kind: string;
  from: { tableName: string };
};
type ManifestChoice = {
  manifestId: string;
  signal: string;
  table: string;
  rowCount: number;
};
export function ArchiveEvidenceForm({
  sources,
  pipelines,
  pipelineId,
  onPipeline,
  manifests,
  loading,
  error,
  pending,
  onSubmit,
}: {
  sources: SourceChoice[];
  pipelines: { id: string; name: string }[];
  pipelineId: string;
  onPipeline: (id: string) => void;
  manifests: ManifestChoice[];
  loading: boolean;
  error?: string;
  pending: boolean;
  onSubmit: (input: CaseEvidenceInput) => void;
}) {
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [manifestId, setManifestId] = useState<string | null>(null);
  const [eventId, setEventId] = useState('');
  const [note, setNote] = useState('');
  const source = sources.find(source => source.id === sourceId);
  const choices = manifests.filter(
    manifest =>
      manifest.table === source?.from.tableName &&
      manifest.signal ===
        (source.kind === 'log'
          ? 'logs'
          : source.kind === 'trace'
            ? 'traces'
            : source.kind === 'metric'
              ? 'metrics'
              : ''),
  );
  const manifest = choices.find(manifest => manifest.manifestId === manifestId);
  const canSubmit =
    !loading &&
    !pending &&
    source != null &&
    manifest != null &&
    /^[a-f0-9]{64}$/.test(eventId.trim());
  return (
    <Stack gap="sm">
      <Text size="sm">
        Open the <Anchor href="/pipelines">pipeline archive workspace</Anchor>{' '}
        to inspect an archive and copy its event ID. The case keeps the checked
        immutable archive reference.
      </Text>
      {loading && (
        <Text size="sm" c="dimmed">
          Loading archive choices…
        </Text>
      )}
      {error && <Alert variant="danger">{error}</Alert>}
      <Select
        label="Evidence source"
        data={sources
          .filter(source => source.kind !== 'session')
          .map(source => ({ value: source.id, label: source.name }))}
        value={sourceId}
        onChange={value => {
          setSourceId(value);
          setManifestId(null);
        }}
        disabled={loading || pending}
      />
      <Select
        label="Archive pipeline"
        data={pipelines.map(pipeline => ({
          value: pipeline.id,
          label: pipeline.name,
        }))}
        value={pipelineId || null}
        onChange={value => {
          if (value) onPipeline(value);
          setManifestId(null);
        }}
        disabled={loading || pending}
      />
      <Select
        label="Pinned archive"
        data={choices.map(manifest => ({
          value: manifest.manifestId,
          label: `${manifest.manifestId} · ${manifest.rowCount} events`,
        }))}
        value={manifestId}
        onChange={setManifestId}
        disabled={loading || pending || !pipelineId || !sourceId}
        description="Only owned archives matching this source's signal and table are available."
      />
      {!loading && pipelineId && sourceId && choices.length === 0 && (
        <Text size="sm" c="dimmed">
          No matching immutable archives are available.
        </Text>
      )}
      <TextInput
        label="Event ID"
        value={eventId}
        onChange={event => setEventId(event.currentTarget.value)}
        maxLength={64}
        description="Copy the 64-character event_id from the inspected archive row."
        disabled={pending}
      />
      <Textarea
        label="Evidence note"
        value={note}
        onChange={event => setNote(event.currentTarget.value)}
        maxLength={2048}
        disabled={pending}
      />
      <Button
        variant="primary"
        disabled={!canSubmit}
        loading={pending}
        onClick={() => {
          const signal = manifest?.signal;
          if (
            source &&
            manifest &&
            (signal === 'logs' || signal === 'traces' || signal === 'metrics')
          )
            onSubmit({
              sourceId: source.id,
              eventId: eventId.trim(),
              note,
              archive: {
                pipelineId,
                manifestId: manifest.manifestId,
                signal,
              },
            });
        }}
      >
        Attach archive evidence
      </Button>
    </Stack>
  );
}
