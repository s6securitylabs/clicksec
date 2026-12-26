import { Anchor, Stack, Text } from '@mantine/core';

import type { CaseFinding } from '@/cases/api';
import { findingQueryUrl } from '@/cases/searchLinks';

export function CaseFindingQueries({ finding }: { finding: CaseFinding }) {
  if (!finding.sourceId) return null;
  const correlation = finding.correlationContext;
  if (!correlation && !finding.ruleSnapshot?.correlation)
    return (
      <Anchor
        size="sm"
        href={findingQueryUrl(finding.sourceId, finding.searchContext)}
      >
        Search these events
      </Anchor>
    );
  if (!correlation)
    return (
      <Text size="sm" variant="warning">
        The evaluated two-stage query is unavailable. The saved rule remains in
        this investigation.
      </Text>
    );
  if (correlation.entityValue == null)
    return (
      <Text size="sm" variant="warning">
        The evaluated entity is unavailable. The saved correlation rule remains
        in this investigation; candidate queries are unavailable.
      </Text>
    );
  return (
    <Stack gap={4}>
      <Text size="xs" c="dimmed">
        {correlation.shape === 'ordered-pair.v1'
          ? 'Ordered pair'
          : 'Same entity window'}{' '}
        · Entity {correlation.entityValue} ({correlation.entityExpression}) ·
        Within {correlation.withinMinutes} minutes
      </Text>
      <Text size="xs" c="dimmed">
        First-stage candidates include the evaluated {correlation.withinMinutes}
        -minute lookback. Second-stage candidates use the evaluated window.
        These queries do not reconstruct exact matched pairs.
      </Text>
      <Anchor
        size="sm"
        href={findingQueryUrl(finding.sourceId, correlation.first)}
      >
        Search first-stage candidates
      </Anchor>
      <Anchor
        size="sm"
        href={findingQueryUrl(finding.sourceId, correlation.second)}
      >
        Search second-stage candidates
      </Anchor>
    </Stack>
  );
}
