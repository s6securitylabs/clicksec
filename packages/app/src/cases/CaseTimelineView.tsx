import { IconFolderPlus, IconQuestionMark } from '@tabler/icons-react';

import type { CaseTimeline, TimelineEntry } from '@/cases/api';
import EmptyState from '@/components/EmptyState';
import {
  type ListColumn,
  ListTable,
  ListTableSection,
} from '@/components/ListTable';
import type { Clock } from '@/detections/useClock';

import { EvidenceRow } from './EvidenceRow';

import styles from './Case.module.scss';

const COLUMNS: ListColumn[] = [
  { label: 'Time' },
  { label: 'Level' },
  { label: 'Event' },
  { label: 'Note' },
];

const REMOVE: ListColumn = { label: 'Remove', hideLabel: true };

const WIDTHS = '84px 112px minmax(0, 1fr) minmax(0, 200px)';

const hasTime = (entry: TimelineEntry) =>
  entry.observedAt != null && !Number.isNaN(Date.parse(entry.observedAt));

/** One group for each day. The API returns the events oldest first. */
function groupByDay(entries: TimelineEntry[], clock: Clock) {
  const days = new Map<string, TimelineEntry[]>();
  for (const entry of entries.filter(hasTime)) {
    const day = clock.day(entry.observedAt ?? '');
    days.set(day, [...(days.get(day) ?? []), entry]);
  }
  return Array.from(days);
}

/**
 * The evidence in time order. An event that cannot be loaded keeps its place
 * and says so, so that a case whose events have aged out does not read as a
 * smaller but complete investigation.
 */
export function CaseTimelineView({
  timeline,
  clock,
  canEdit = false,
  canRemove = true,
}: {
  timeline: CaseTimeline;
  clock: Clock;
  canEdit?: boolean;
  canRemove?: boolean;
}) {
  if (timeline.total === 0) {
    return (
      <EmptyState
        variant="card"
        fullWidth
        icon={<IconFolderPlus />}
        title="No evidence yet"
        description="Open an event in Search and add it to this investigation. It then shows up here in time order."
      />
    );
  }

  const columns = canEdit && canRemove ? [...COLUMNS, REMOVE] : COLUMNS;
  const widths = canEdit && canRemove ? `${WIDTHS} 28px` : WIDTHS;
  const withoutTime = timeline.entries.filter(entry => !hasTime(entry));
  const renderRow = (entry: TimelineEntry) => (
    <EvidenceRow
      key={`${entry.sourceId}-${entry.eventId}`}
      caseId={timeline.caseId}
      entry={entry}
      clock={clock}
      canEdit={canEdit}
      canRemove={canRemove}
    />
  );

  return (
    <>
      {timeline.partial && (
        <div className={styles.partial} role="note">
          <IconQuestionMark size={16} aria-hidden="true" />
          <span>
            <strong>
              {timeline.unavailable} of {timeline.total}{' '}
              {timeline.total === 1 ? 'event' : 'events'} could not be loaded.
            </strong>{' '}
            {timeline.unavailable === 1 ? 'It stays' : 'They stay'} in the list
            with the reason, so that the record is complete.
          </span>
        </div>
      )}
      <div data-testid="case-timeline">
        <ListTable label="Evidence" columns={columns} widths={widths} compact>
          {groupByDay(timeline.entries, clock).map(([day, entries]) => (
            <ListTableSection
              key={day}
              title={day}
              hint={clock.zoneAt(entries[0].observedAt ?? '')}
              columnCount={columns.length}
            >
              {entries.map(renderRow)}
            </ListTableSection>
          ))}
          {withoutTime.length > 0 && (
            <ListTableSection
              title="Time unknown"
              hint="Not in time order, because the time of the event is not known"
              columnCount={columns.length}
            >
              {withoutTime.map(renderRow)}
            </ListTableSection>
          )}
        </ListTable>
      </div>
    </>
  );
}
