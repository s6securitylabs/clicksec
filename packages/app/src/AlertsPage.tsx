import Head from 'next/head';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Alert, Anchor, Button, Loader, Stack, Text } from '@mantine/core';
import { IconBell } from '@tabler/icons-react';

import {
  AlertFilters,
  useAlertFilters,
} from '@/components/alerts/AlertFilters';
import { AlertRow } from '@/components/alerts/AlertRow';
import EmptyState from '@/components/EmptyState';
import {
  type ListColumn,
  ListTable,
  ListTableSection,
} from '@/components/ListTable';
import { PageHeader } from '@/components/PageHeader';
import { RULE_GROUPS } from '@/detections/ruleStatus';
import { GROUP_ICONS } from '@/detections/RuleStatusBadge';
import { GROUP_HINTS, GROUP_LABELS } from '@/detections/ruleText';
import { SenderWarning } from '@/detections/SenderWarning';
import { useAlertRows } from '@/detections/useAlertRows';
import { useClock } from '@/detections/useClock';

import { useBrandDisplayName } from './theme/ThemeProvider';
import { withAppNav } from './layout';

import styles from '@styles/ListPage.module.scss';

const COLUMNS: ListColumn[] = [
  { label: 'State' },
  { label: 'Alert' },
  { label: 'Value now' },
  { label: 'For how long' },
  { label: 'Last 20 checks' },
  { label: 'Actions', hideLabel: true },
];

const COLUMN_WIDTHS =
  '118px minmax(0, 1fr) minmax(112px, 0.4fr) 128px 124px 196px';

const HOW_TO_CREATE: ReactNode = (
  <>
    Alerts are made from{' '}
    <Anchor component={Link} href="/search/list" inherit>
      saved searches
    </Anchor>
    ,{' '}
    <Anchor component={Link} href="/dashboards/list" inherit>
      dashboard charts
    </Anchor>{' '}
    and{' '}
    <Anchor component={Link} href="/detections" inherit>
      detections
    </Anchor>
    .{' '}
    <Anchor
      href="https://clickhouse.com/docs/use-cases/observability/clickstack/alerts"
      target="_blank"
      rel="noopener noreferrer"
      inherit
    >
      Read how alerts work
    </Anchor>
  </>
);

function AlertList({ alerts }: { alerts: ReturnType<typeof useAlertRows> }) {
  const { rows, now } = alerts;
  const clock = useClock(now);
  const filters = useAlertFilters(rows);

  if (alerts.error) {
    return (
      <Alert variant="danger" title="Could not load the alerts">
        <Stack gap="xs" align="flex-start">
          <Text size="sm">
            It is not known whether anything is firing. Try again when the
            server is available.
          </Text>
          <Button
            variant="secondary"
            onClick={alerts.refetch}
            loading={alerts.isRefetching}
          >
            Retry alerts
          </Button>
        </Stack>
      </Alert>
    );
  }
  if (alerts.isLoading) return <Loader aria-label="Loading alerts" />;
  if (rows.length === 0) {
    return (
      <EmptyState
        icon={<IconBell size={32} />}
        title="No alerts created yet"
        description={HOW_TO_CREATE}
      />
    );
  }

  return (
    <>
      {alerts.isStale && (
        <Alert variant="warning" title="This list is not up to date">
          It could not be read again, so it shows how things were at{' '}
          {clock.format(now)}.
        </Alert>
      )}
      {alerts.isPartial && (
        <Alert variant="warning" title="Some alerts here may be off or deleted">
          The list of detections could not be read in full, so this page cannot
          tell which ones.
        </Alert>
      )}
      <AlertFilters filters={filters} />
      {filters.visible.length === 0 ? (
        <EmptyState
          variant="card"
          icon={<IconBell size={32} />}
          title="No matching alerts"
          description="Try another search or filter."
        />
      ) : (
        <ListTable label="Alerts" columns={COLUMNS} widths={COLUMN_WIDTHS}>
          {RULE_GROUPS.map(group => {
            const inGroup = filters.visible.filter(row => row.group === group);
            return inGroup.length === 0 ? null : (
              <ListTableSection
                key={group}
                title={GROUP_LABELS[group]}
                hint={GROUP_HINTS[group]}
                icon={GROUP_ICONS[group]}
                count={inGroup.length}
                columnCount={COLUMNS.length}
              >
                {inGroup.map(row => (
                  <AlertRow key={row.id} row={row} now={now} clock={clock} />
                ))}
              </ListTableSection>
            );
          })}
        </ListTable>
      )}
      <Text size="xs" c="dimmed">
        {HOW_TO_CREATE}
      </Text>
    </>
  );
}

export default function AlertsPage() {
  const brandName = useBrandDisplayName();
  const alerts = useAlertRows();
  const clock = useClock(alerts.now);
  return (
    <div data-testid="alerts-page" className="AlertsPage">
      <Head>
        <title>{`Alerts - ${brandName}`}</title>
      </Head>
      <PageHeader
        title="Alerts"
        leading={
          alerts.now > 0 && (
            <span className={styles.headerNote}>
              Updated {clock.format(alerts.now)}, {clock.zone}
            </span>
          )
        }
      />
      <div className={styles.content}>
        <SenderWarning />
        <AlertList alerts={alerts} />
      </div>
    </div>
  );
}

AlertsPage.getLayout = withAppNav;
