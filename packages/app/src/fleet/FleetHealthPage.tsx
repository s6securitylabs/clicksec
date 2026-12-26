import React, { useEffect } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import { useQueryState } from 'nuqs';
import { useForm, useWatch } from 'react-hook-form';
import { SourceKind } from '@hyperdx/common-utils/dist/types';
import {
  ActionIcon,
  Alert,
  Anchor,
  Breadcrumbs,
  Group,
  Stack,
  Text,
  Tooltip,
  VisuallyHidden,
} from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';

import api from '@/api';
import { PageLayout } from '@/components/PageLayout';
import { SourceSelectControlled } from '@/components/SourceSelect';
import { TimePicker } from '@/components/TimePicker';
import { NOW } from '@/config';
import { useDashboardRefresh } from '@/hooks/useDashboardRefresh';
import { useResolvedSourceParam } from '@/hooks/useResolvedSourceParam';
import { withAppNav } from '@/layout';
import { useSource, useSources } from '@/source';
import { useBrandDisplayName } from '@/theme/ThemeProvider';
import { useTimeQuery } from '@/timeQuery';

import FleetHealthCharts from './FleetHealthCharts';
import FleetHealthOverview from './FleetHealthOverview';

const safeError = (error: unknown) =>
  error instanceof Error && error.message !== ''
    ? error.message
    : 'The request could not be completed.';
const DEFAULT_RANGE_MS: [number, number] = [NOW - 60 * 60 * 1000, NOW];

const FleetHealthPage: React.FC & {
  getLayout?: (page: React.ReactNode) => React.ReactNode;
} = () => {
  const brandName = useBrandDisplayName();
  const summary = api.useFleetSummary();
  const { data: sources, isLoading: sourcesLoading } = useSources();
  const [metricSourceParam, setMetricSourceParam] =
    useQueryState('metricSource');
  const { source: resolvedMetricSource } = useResolvedSourceParam(
    metricSourceParam,
    { kinds: [SourceKind.Metric] },
  );
  const firstMetricSource = sources?.find(
    source => source.kind === SourceKind.Metric,
  );
  const metricSourceId =
    resolvedMetricSource?.id ??
    (metricSourceParam == null ? firstMetricSource?.id : undefined);
  const { data: metricSource } = useSource({
    id: metricSourceId,
    kinds: [SourceKind.Metric],
  });
  const { control } = useForm({ values: { metricSourceId } });
  const watchedMetricSourceId = useWatch({ control, name: 'metricSourceId' });

  useEffect(() => {
    if (metricSourceParam == null && metricSourceId != null) {
      setMetricSourceParam(metricSourceId);
    }
  }, [metricSourceId, metricSourceParam, setMetricSourceParam]);
  useEffect(() => {
    if (
      watchedMetricSourceId != null &&
      watchedMetricSourceId !== metricSourceId
    ) {
      setMetricSourceParam(watchedMetricSourceId);
    }
  }, [metricSourceId, setMetricSourceParam, watchedMetricSourceId]);

  const {
    searchedTimeRange,
    displayedTimeInputValue,
    setDisplayedTimeInputValue,
    onSearch,
    onTimeRangeSelect,
  } = useTimeQuery({
    defaultValue: 'Past 1h',
    defaultTimeRange: DEFAULT_RANGE_MS,
    isLiveEnabled: false,
  });
  const { manualRefreshCooloff, refresh } = useDashboardRefresh({
    searchedTimeRange,
    onTimeRangeSelect,
    isLive: false,
  });

  const breadcrumbs = (
    <Breadcrumbs fz="sm">
      <Anchor component={Link} href="/fleet" fz="sm">
        Fleet
      </Anchor>
      <Text fz="sm" c="var(--color-text-muted)">
        Fleet Health
      </Text>
    </Breadcrumbs>
  );
  const leading = (
    <SourceSelectControlled
      name="metricSourceId"
      control={control}
      allowedSourceKinds={[SourceKind.Metric]}
      size="xs"
      allowDeselect={false}
      aria-label="Metrics source"
    />
  );
  const actions = (
    <Group gap="xs">
      <form
        aria-label="Fleet health time range"
        onSubmit={event => {
          event.preventDefault();
          onSearch(displayedTimeInputValue);
        }}
      >
        <TimePicker
          data-testid="fleet-health-time-picker"
          inputValue={displayedTimeInputValue}
          setInputValue={setDisplayedTimeInputValue}
          onSearch={onSearch}
        />
      </form>
      <Tooltip label="Refresh fleet health" withArrow>
        <ActionIcon
          variant="secondary"
          size="lg"
          aria-label="Refresh fleet health"
          onClick={() => {
            refresh();
            summary.refetch();
          }}
          loading={manualRefreshCooloff || summary.isFetching}
          disabled={manualRefreshCooloff}
        >
          <IconRefresh size={18} />
        </ActionIcon>
      </Tooltip>
    </Group>
  );

  return (
    <>
      <Head>
        <title>Fleet Health - {brandName}</title>
      </Head>
      <PageLayout
        breadcrumbs={breadcrumbs}
        leading={leading}
        actions={actions}
        padded
        data-testid="fleet-health-page"
        content={
          <section aria-label="Fleet health">
            <VisuallyHidden component="h1">Fleet Health</VisuallyHidden>
            <Stack gap="sm">
              {summary.isError && metricSource != null && (
                <Alert title="Partial data" role="status">
                  Durable agent summary is unavailable. Metric charts continue
                  to report their own state and time range independently.
                </Alert>
              )}
              <FleetHealthOverview
                summary={summary.data}
                loading={summary.isLoading}
                summaryError={
                  summary.isError ? safeError(summary.error) : undefined
                }
              />
              {sourcesLoading ? (
                <Alert title="Loading metrics sources" role="status">
                  Collector self-telemetry charts will load independently.
                </Alert>
              ) : metricSource == null ? (
                <Alert title="Select a metrics source">
                  Fleet self-telemetry needs an actual metrics source.{' '}
                  <Anchor component={Link} href="/team#sources">
                    Configure sources in Team Settings
                  </Anchor>
                  .
                </Alert>
              ) : (
                <FleetHealthCharts
                  metricSource={metricSource}
                  dateRange={searchedTimeRange}
                />
              )}
            </Stack>
          </section>
        }
      />
    </>
  );
};

FleetHealthPage.getLayout = withAppNav;

export default FleetHealthPage;
