import { Code } from '@mantine/core';

import type { TimelineEntry } from '@/cases/api';
import type { Clock } from '@/detections/useClock';
import { useSources } from '@/source';

import { Facts } from './Facts';

import styles from './Case.module.scss';

/** Everything that is known about one event, as it was stored. */
export function EvidenceDetails({
  id,
  entry,
  clock,
}: {
  id: string;
  entry: TimelineEntry;
  clock: Clock;
}) {
  const { data: sources } = useSources();
  const source = sources?.find(({ id }) => id === entry.sourceId);
  const { sourceSnapshot, archive } = entry.provenance ?? {};
  return (
    <div id={id} className={styles.panel}>
      <Facts
        items={[
          ['Event ID', <Code key="id">{entry.eventId}</Code>],
          ['Exact time (UTC)', entry.observedAt ?? 'Unknown'],
          [
            'Source',
            source ? `${source.name} (${entry.sourceId})` : entry.sourceId,
          ],
          [
            'Table',
            sourceSnapshot
              ? `${sourceSnapshot.databaseName}.${sourceSnapshot.tableName}`
              : null,
          ],
          [
            'Archive',
            archive ? `${archive.manifestId} (${archive.signal})` : null,
          ],
          [
            'Added here',
            `${clock.moment(entry.addedAt)}, ${clock.zoneAt(entry.addedAt)}`,
          ],
          [
            'Whole event',
            entry.event ? (
              <Code block className={styles.event}>
                {JSON.stringify(entry.event, null, 2)}
              </Code>
            ) : null,
          ],
        ]}
      />
    </div>
  );
}
