import { useState } from 'react';
import { Anchor, Group, Select, Stack, Text } from '@mantine/core';

import type { TimelineEntry } from '@/cases/api';
import { getEntityValues } from '@/cases/eventText';
import { caseSearchUrl } from '@/cases/searchLinks';
import { useSources } from '@/source';

export function EvidencePivots({ entry }: { entry: TimelineEntry }) {
  const { data: sources, isLoading, error } = useSources();
  const [target, setTarget] = useState(entry.sourceId);
  const targetSource = sources?.find(source => source.id === target);
  const snapshot = entry.provenance?.sourceSnapshot;
  const changedSource =
    target === entry.sourceId &&
    snapshot != null &&
    targetSource != null &&
    (targetSource.from.databaseName !== snapshot.databaseName ||
      targetSource.from.tableName !== snapshot.tableName ||
      targetSource.connection !== snapshot.connectionId);
  const values = entry.event ? getEntityValues(entry.event) : [];
  const timeUnavailable =
    entry.provenance?.searchContext == null &&
    (entry.observedAt == null ||
      !Number.isFinite(Date.parse(entry.observedAt)));
  if (!entry.available || values.length === 0) return null;
  return (
    <Stack gap="xs" mt="xs">
      <Select
        label="Related event source"
        value={target}
        onChange={value => {
          if (value) setTarget(value);
        }}
        data={(sources ?? [])
          .filter(source => source.kind !== 'session')
          .map(source => ({ value: source.id, label: source.name }))}
        size="xs"
        disabled={isLoading || error != null}
      />
      {isLoading && (
        <Text size="xs" c="dimmed">
          Loading related sources…
        </Text>
      )}
      {error != null && (
        <Text size="xs" variant="warning">
          Related sources could not be loaded. Retry when the server is
          available.
        </Text>
      )}
      {changedSource && (
        <Text size="xs" variant="warning">
          The original source now points to different storage. Select a source
          for related events.
        </Text>
      )}
      {timeUnavailable && (
        <Text size="xs" c="dimmed">
          Related-event search is unavailable because its time window is
          unknown.
        </Text>
      )}
      <Group gap="xs">
        {!changedSource &&
          targetSource != null &&
          values.map(entity => {
            if (targetSource?.kind === 'metric' && entity.field === 'TraceId')
              return null;
            const crossSignalMap =
              target !== entry.sourceId &&
              targetSource?.kind === 'metric' &&
              entity.field === 'ServiceName'
                ? { field: 'ResourceAttributes', mapKey: 'service.name' }
                : entity.mapKey != null && target !== entry.sourceId
                  ? {
                      field:
                        entity.field === 'ResourceAttributes' ||
                        targetSource?.kind === 'metric'
                          ? 'ResourceAttributes'
                          : targetSource?.kind === 'trace'
                            ? 'SpanAttributes'
                            : 'LogAttributes',
                      mapKey: entity.mapKey,
                    }
                  : entity;
            const href = caseSearchUrl({
              sourceId: target,
              originalSourceId: entry.sourceId,
              ...crossSignalMap,
              value: entity.value,
              context: entry.provenance?.searchContext,
              observedAt: entry.observedAt,
            });
            if (href == null) return null;
            return (
              <Anchor
                key={`${entity.field}-${entity.mapKey}-${entity.value}`}
                size="xs"
                href={href}
              >
                Find {entity.mapKey ?? entity.field}: {entity.value}
              </Anchor>
            );
          })}
      </Group>
      {target !== entry.sourceId && !timeUnavailable && (
        <Text size="xs" c="dimmed">
          The saved time window is retained. Filters from the original source
          apply only there.
        </Text>
      )}
    </Stack>
  );
}
