import { useEffect, useState } from 'react';
import { ALERT_INTERVAL_TO_MINUTES } from '@hyperdx/common-utils/dist/types';
import {
  Alert,
  Button,
  Group,
  Select,
  Stack,
  Table,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';

import { NOW } from '@/config';
import {
  type DetectionDefinition,
  type DetectionSummary,
  useDetectionCatalog,
  useDetectionMutation,
  useDetectionPreview,
} from '@/detections/api';
import { CorrelationFields } from '@/detections/CorrelationFields';
import { DashboardDetectionNotice } from '@/detections/DashboardDetectionNotice';
import {
  definitionFingerprint,
  emptyDetectionDefinition,
} from '@/detections/definition';
import { DetectionRuleFields } from '@/detections/DetectionRuleFields';

export function DetectionEditor({
  detection,
  onSaved,
  onPreviewReady,
}: {
  detection?: DetectionSummary;
  onSaved: (id: string) => void;
  onPreviewReady?: (ready: boolean) => void;
}) {
  const [draft, setDraft] = useState<DetectionDefinition>(
    detection ?? emptyDetectionDefinition,
  );
  const catalog = useDetectionCatalog();
  const mutation = useDetectionMutation();
  const preview = useDetectionPreview();
  const [previewKey, setPreviewKey] = useState('');
  const fingerprint = definitionFingerprint(draft);
  const [range, setRange] = useState(() => {
    const interval = ALERT_INTERVAL_TO_MINUTES[draft.interval] * 60000;
    const to = Math.floor(NOW / interval) * interval;
    return {
      from: new Date(to - interval * 5).toISOString(),
      to: new Date(to).toISOString(),
    };
  });
  const savedFingerprint = detection
    ? definitionFingerprint(detection)
    : undefined;
  useEffect(() => {
    onPreviewReady?.(
      savedFingerprint === fingerprint &&
        previewKey === fingerprint &&
        Boolean(preview.data),
    );
  }, [fingerprint, savedFingerprint, onPreviewReady, preview.data, previewKey]);
  const change = (values: Partial<DetectionDefinition>) =>
    setDraft(current => ({ ...current, ...values }));
  const valid = Boolean(
    draft.name?.trim() &&
      draft.savedSearchId &&
      Number.isFinite(draft.threshold) &&
      (!draft.correlation ||
        (draft.correlation.entityExpression.trim() &&
          draft.correlation.secondWhere.trim())),
  );
  const save = () =>
    mutation.mutate(
      detection
        ? {
            action: 'update',
            id: detection._id,
            expectedVersion: detection.version,
            definition: draft,
          }
        : { action: 'create', definition: draft },
      {
        onSuccess: result => {
          if (result?.data?._id) onSaved(result.data._id);
        },
      },
    );
  const test = () => {
    if (!draft.savedSearchId) return;
    preview.mutate(
      {
        savedSearchId: draft.savedSearchId,
        detection: {
          interval: draft.interval,
          threshold: draft.threshold,
          thresholdMax: draft.thresholdMax,
          thresholdType: draft.thresholdType,
          numConsecutiveWindows: draft.numConsecutiveWindows,
        },
        query: draft.query,
        where: draft.query?.where,
        whereLanguage: draft.query?.whereLanguage,
        groupBy: draft.groupBy,
        correlation: draft.correlation,
        ...range,
      },
      { onSuccess: () => setPreviewKey(fingerprint) },
    );
  };
  if (draft.source === 'tile')
    return <DashboardDetectionNotice dashboardId={draft.dashboardId} />;
  return (
    <Stack gap="sm">
      <TextInput
        label="Detection name"
        value={draft.name ?? ''}
        maxLength={512}
        onChange={event => change({ name: event.currentTarget.value })}
      />
      {catalog.error && (
        <Alert
          variant="danger"
          title="Could not load source and destination choices"
        >
          Your draft is kept. Retry when the server is available.
        </Alert>
      )}
      <Select
        label="Saved search"
        value={draft.savedSearchId ?? null}
        searchable
        disabled={catalog.isLoading}
        data={(catalog.data?.savedSearches ?? []).map(saved => ({
          value: saved._id,
          label: saved.name || saved._id,
        }))}
        onChange={id => {
          const saved = catalog.data?.savedSearches.find(
            item => item._id === id,
          );
          if (saved)
            change({
              savedSearchId: saved._id,
              query: {
                sourceId: saved.source,
                where: saved.where ?? '',
                whereLanguage:
                  saved.whereLanguage === 'lucene' ? 'lucene' : 'sql',
                select: saved.select,
                filters: saved.filters ?? [],
              },
            });
        }}
      />
      <Select
        label="First-stage language"
        value={draft.query?.whereLanguage ?? 'sql'}
        data={['sql', 'lucene']}
        onChange={language =>
          change({
            query: {
              ...draft.query,
              where: draft.query?.where ?? '',
              filters: draft.query?.filters ?? [],
              whereLanguage: language === 'lucene' ? 'lucene' : 'sql',
            },
          })
        }
      />
      <Textarea
        label="First-stage predicate"
        value={draft.query?.where ?? ''}
        onChange={event =>
          change({
            query: {
              ...draft.query,
              where: event.currentTarget.value,
              whereLanguage: draft.query?.whereLanguage ?? 'sql',
              filters: draft.query?.filters ?? [],
            },
          })
        }
      />
      <CorrelationFields
        value={draft.correlation}
        onChange={correlation => change({ correlation })}
      />
      <DetectionRuleFields
        draft={draft}
        catalog={catalog.data}
        change={change}
      />
      <Text size="xs" c="dimmed">
        Saving an edit disables this rule. Test the saved configuration before
        enabling it.
      </Text>
      <Group>
        <Button
          variant="primary"
          disabled={!valid || mutation.isPending}
          onClick={save}
        >
          Save disabled draft
        </Button>
      </Group>
      {mutation.error && (
        <Alert variant="danger" title="Could not save detection">
          Your draft is kept. If the rule changed, reload and review the latest
          version.
        </Alert>
      )}
      <Group grow>
        <TextInput
          label="Preview from (UTC)"
          value={range.from}
          onChange={event => {
            const from = event.currentTarget.value;
            setRange(current => ({
              ...current,
              from,
            }));
            setPreviewKey('');
          }}
        />
        <TextInput
          label="Preview to (UTC)"
          value={range.to}
          onChange={event => {
            const to = event.currentTarget.value;
            setRange(current => ({
              ...current,
              to,
            }));
            setPreviewKey('');
          }}
        />
      </Group>
      <Text size="xs" c="dimmed">
        Preview scans at most seven days and returns at most 200 group windows.
        Correlation requires complete windows aligned to the evaluation
        interval. It sends no notification and writes no finding.
      </Text>
      <Button
        variant="secondary"
        disabled={!valid || preview.isPending}
        onClick={test}
      >
        Test detection
      </Button>
      {preview.error && (
        <Alert variant="danger" title="Could not test detection">
          {preview.error instanceof Error
            ? preview.error.message
            : 'No result can be reported. Your draft is kept.'}
        </Alert>
      )}
      {preview.data && previewKey === fingerprint && (
        <>
          <Text>
            {preview.data.evaluated} windows evaluated ·{' '}
            {preview.data.wouldFireCount} would fire
          </Text>
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Window</Table.Th>
                <Table.Th>Entity</Table.Th>
                <Table.Th>Value</Table.Th>
                <Table.Th>State</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {preview.data.windows.map(window => (
                <Table.Tr key={`${window.startTime}-${window.group}`}>
                  <Table.Td>{window.startTime}</Table.Td>
                  <Table.Td>{window.group || 'All events'}</Table.Td>
                  <Table.Td>{window.value}</Table.Td>
                  <Table.Td>{window.state}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </>
      )}
    </Stack>
  );
}
