import { Card, Group, SimpleGrid, Skeleton, Stack, Text } from '@mantine/core';

import { getFleetHealthTruth } from './fleetState';
import type { FleetRolloutStatus, FleetSummary } from './types';

type Props = {
  summary?: FleetSummary;
  rolloutStatus?: FleetRolloutStatus | null;
  loading?: boolean;
};

const SummaryCard = ({
  title,
  value,
  detail,
  loading,
}: {
  title: string;
  value: string;
  detail: string;
  loading?: boolean;
}) => (
  <Card withBorder padding="sm" radius="sm">
    <Stack gap={4} mih={62}>
      <Text component="h2" size="xs" fw={600} c="var(--color-text-muted)">
        {title}
      </Text>
      {loading ? (
        <Skeleton height={20} width="55%" aria-label={`Loading ${title}`} />
      ) : (
        <>
          <Text size="lg" fw={600} lh={1.1}>
            {value}
          </Text>
          <Text size="xs" c="var(--color-text-muted)">
            {detail}
          </Text>
        </>
      )}
    </Stack>
  </Card>
);

export default function FleetSummaryCards({
  summary,
  rolloutStatus,
  loading,
}: Props) {
  const truth = summary == null ? null : getFleetHealthTruth(summary);
  const active = rolloutStatus?.activeRollout;
  const denominator = summary?.totalAgents ?? 0;

  return (
    <section aria-label="Fleet summary">
      <SimpleGrid cols={{ base: 1, xs: 2, lg: 4 }} spacing="sm">
        <SummaryCard
          title="Enrolled agents"
          value={summary == null ? '—' : String(summary.totalAgents)}
          detail={
            summary == null ? 'Data unavailable' : `As of ${summary.asOf}`
          }
          loading={loading}
        />
        <SummaryCard
          title="Healthy agents"
          value={
            truth?.healthyTargeted == null
              ? '—'
              : `${truth.healthyTargeted} of ${denominator}`
          }
          detail={
            truth?.healthyTargeted == null
              ? 'Data unavailable'
              : 'All agents have current applied and healthy evidence'
          }
          loading={loading}
        />
        <SummaryCard
          title="Drifted or unknown"
          value={
            truth == null ? '—' : `${truth.driftedOrUnknown} of ${denominator}`
          }
          detail={
            summary == null
              ? 'Data unavailable'
              : `${summary.freshness.stale} stale`
          }
          loading={loading}
        />
        <SummaryCard
          title="Active rollout"
          value={
            rolloutStatus === undefined
              ? 'Data unavailable'
              : active == null
                ? 'No active rollout'
                : `${active.fromVersion} → ${active.toVersion}`
          }
          detail={
            rolloutStatus === undefined
              ? 'Rollout status unavailable'
              : active == null
                ? 'No rollout is currently active'
                : `${rolloutStatus?.totalTargets ?? 0} targeted · ${rolloutStatus?.aggregate ?? 'partial'}`
          }
          loading={loading}
        />
      </SimpleGrid>
      {summary?.status !== 'healthy' && summary != null && (
        <Group gap="xs" mt="xs" role="status">
          <Text size="xs" c="var(--color-text-warning)">
            Fleet is {summary.status}; partial, failed, stale, and unknown
            states are not healthy.
          </Text>
        </Group>
      )}
    </section>
  );
}
