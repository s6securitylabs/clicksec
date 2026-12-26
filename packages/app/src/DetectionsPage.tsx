import Head from 'next/head';
import Link from 'next/link';
import { Alert, Button, Loader, Stack, Text } from '@mantine/core';
import { IconPlus, IconRadar2 } from '@tabler/icons-react';

import {
  DetectionFilters,
  useDetectionFilters,
} from '@/components/detections/DetectionFilters';
import { DetectionRow } from '@/components/detections/DetectionRow';
import EmptyState from '@/components/EmptyState';
import {
  type ListColumn,
  ListTable,
  ListTableSection,
} from '@/components/ListTable';
import { PageHeader } from '@/components/PageHeader';
import { SenderWarning } from '@/detections/SenderWarning';
import { useClock } from '@/detections/useClock';
import { useDetectionRows } from '@/detections/useDetectionRows';
import { withAppNav } from '@/layout';
import { usePermissions } from '@/usePermissions';

import styles from '@styles/ListPage.module.scss';

const COLUMNS: ListColumn[] = [
  { label: 'Result' },
  { label: 'Rule' },
  { label: 'Fires when' },
  { label: 'Runs on' },
  { label: 'Notifies' },
  { label: 'Version' },
  { label: 'Rule is' },
];

const COLUMN_WIDTHS =
  '112px minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 0.8fr) 56px 52px';

function DetectionTable({
  detections,
}: {
  detections: ReturnType<typeof useDetectionRows>;
}) {
  const { rows, now, total } = detections;
  const clock = useClock(now);
  const filters = useDetectionFilters(rows);

  if (detections.error) {
    return (
      <Alert variant="danger" title="Could not load detections">
        <Stack gap="xs" align="flex-start">
          <Text size="sm">Try again when the server is available.</Text>
          <Button
            onClick={() => void detections.refetch()}
            loading={detections.isRefetching}
            variant="secondary"
          >
            Retry detections
          </Button>
        </Stack>
      </Alert>
    );
  }
  if (detections.isLoading) return <Loader aria-label="Loading detections" />;
  if (rows.length === 0) {
    return (
      <EmptyState
        icon={<IconRadar2 size={32} />}
        title="No detections yet"
        description="A detection is a rule that checks a search or a chart on a schedule."
      />
    );
  }

  return (
    <>
      {detections.isStale && (
        <Alert variant="warning" title="This list is not up to date">
          It could not be read again, so it shows how things were at{' '}
          {clock.format(now)}.
        </Alert>
      )}
      {detections.isMissingChecks && (
        <Alert variant="warning" title="The last checks could not be read">
          A rule that shows as OK here may not have been checked for a while.
        </Alert>
      )}
      {rows.length < total && (
        <Alert variant="warning" title={`Showing ${rows.length} of ${total}`}>
          Only the detections that were changed most recently are listed.
          Search, filters and sorting do not reach the others.
        </Alert>
      )}
      <DetectionFilters filters={filters} />
      {filters.visible.length === 0 ? (
        <EmptyState
          variant="card"
          icon={<IconRadar2 size={32} />}
          title="No matching detections"
          description="Try another search or filter."
        />
      ) : (
        <ListTable label="Detections" columns={COLUMNS} widths={COLUMN_WIDTHS}>
          <ListTableSection>
            {filters.visible.map(row => (
              <DetectionRow key={row.id} row={row} clock={clock} />
            ))}
          </ListTableSection>
        </ListTable>
      )}
      <Text size="xs" c="dimmed">
        Test a draft before you turn it on. Each finding keeps the version of
        the rule that made it.
      </Text>
    </>
  );
}

function getSummary({ rows, total }: ReturnType<typeof useDetectionRows>) {
  if (rows.length === 0) return null;
  const on = rows.filter(row => row.detection.enabled).length;
  return rows.length < total
    ? `${total} rules`
    : `${total} ${total === 1 ? 'rule' : 'rules'}, ${on} on`;
}

export default function DetectionsPage() {
  const permissions = usePermissions();
  const detections = useDetectionRows();
  const clock = useClock(detections.now);
  const summary = getSummary(detections);
  return (
    <div>
      <Head>
        <title>Detections - ClickSec</title>
      </Head>
      <PageHeader
        title="Detections"
        leading={
          summary && (
            <span className={styles.headerNote}>
              {summary}. Updated {clock.format(detections.now)}, {clock.zone}
            </span>
          )
        }
        actions={
          permissions.can('detection:write') && (
            <Button
              component={Link}
              href="/detections/new"
              variant="primary"
              className={styles.create}
              leftSection={<IconPlus size={16} />}
            >
              Create detection
            </Button>
          )
        }
      />
      <div className={styles.content}>
        <SenderWarning />
        <DetectionTable detections={detections} />
      </div>
    </div>
  );
}
DetectionsPage.getLayout = withAppNav;
