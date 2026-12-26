import { Alert, Anchor } from '@mantine/core';

export function DashboardDetectionNotice({
  dashboardId,
}: {
  dashboardId?: string;
}) {
  return (
    <Alert variant="warning" title="Dashboard detection">
      Edit this detection from its dashboard. Findings and execution history
      remain available here.
      {dashboardId && (
        <Anchor href={`/dashboards/${encodeURIComponent(dashboardId)}`} ml="xs">
          Open dashboard
        </Anchor>
      )}
    </Alert>
  );
}
