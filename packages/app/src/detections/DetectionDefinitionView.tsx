import { Code, Paper, Stack, Text } from '@mantine/core';

import type { DetectionSummary } from '@/detections/api';

export function DetectionDefinitionView({
  detection,
}: {
  detection: DetectionSummary;
}) {
  return (
    <Stack gap="sm">
      <Text size="sm">
        {detection.source === 'tile' ? 'Dashboard tile' : 'Saved-search events'}{' '}
        · interval {detection.interval} · {detection.thresholdType}{' '}
        {detection.threshold}
        {detection.thresholdMax != null
          ? ` to ${detection.thresholdMax}`
          : ''}{' '}
        · consecutive windows {detection.numConsecutiveWindows ?? 1}
      </Text>
      {detection.query && (
        <Paper withBorder p="sm">
          <Text size="xs" c="dimmed">
            Saved predicate ({detection.query.whereLanguage})
          </Text>
          <Code block>{detection.query.where || 'All events'}</Code>
        </Paper>
      )}
      {detection.correlation && (
        <>
          <Text size="sm">
            {detection.correlation.shape} · entity{' '}
            {detection.correlation.entityExpression} ·{' '}
            {detection.correlation.withinMinutes} minutes
          </Text>
          <Code block>{detection.correlation.secondWhere}</Code>
          <Text size="xs" c="dimmed">
            One unsampled log or trace source, at most 5,000 events and 1,000
            entities. Conflicts, unknown identities and overflows are refused.
            Closed windows are not replayed when late events arrive.
          </Text>
        </>
      )}
      {detection.note && <Text size="sm">{detection.note}</Text>}
    </Stack>
  );
}
