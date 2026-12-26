import { useId } from 'react';
import cx from 'classnames';
import { useDisclosure } from '@mantine/hooks';
import { IconQuestionMark } from '@tabler/icons-react';

import type { TimelineEntry } from '@/cases/api';
import { EvidencePivots } from '@/cases/EvidencePivots';
import { ListTableCell, ListTableRow } from '@/components/ListTable';
import { StateBadge } from '@/components/StateBadge';
import type { Clock } from '@/detections/useClock';

import { DisclosureButton } from './DisclosureButton';
import { describeEvent, getEntityValues } from './eventText';
import { EvidenceDetails } from './EvidenceDetails';
import { EvidenceNote } from './EvidenceNote';
import { RemoveEvidence } from './RemoveEvidence';

import styles from './Case.module.scss';

const REASONS: Record<string, string> = {
  not_found: 'No matching event was found in storage.',
  expired: 'The pinned archive has expired.',
  ambiguous:
    'Conflicting rows share this event identity, so the evidence is held back.',
  unavailable: 'Storage could not be queried. Retry when it is available.',
  legacy: 'This event has no admitted stable identity.',
};

const describeReason = ({ unavailableReason }: TimelineEntry) =>
  REASONS[unavailableReason ?? 'unavailable'] ?? 'The reason is not known.';

export function EvidenceRow({
  caseId,
  entry,
  clock,
  canEdit,
  canRemove,
}: {
  caseId: string;
  entry: TimelineEntry;
  clock: Clock;
  canEdit: boolean;
  canRemove: boolean;
}) {
  const [showsRelated, related] = useDisclosure(false);
  const [showsDetails, details] = useDisclosure(false);
  const id = useId();
  // An event that did not load must never look like one that did.
  const event = entry.available ? entry.event : undefined;
  const text = event && describeEvent(event);
  const about = text?.message.slice(0, 120) ?? `event ${entry.eventId}`;
  const hasRelated =
    event != null &&
    entry.provenance != null &&
    getEntityValues(event).length > 0;

  return (
    <ListTableRow className={styles.evidence}>
      <ListTableCell narrow="half" className={styles.time}>
        {entry.observedAt ? (
          clock.time(entry.observedAt)
        ) : (
          <span className={styles.unknown}>Unknown</span>
        )}
      </ListTableCell>
      <ListTableCell narrow="half">
        {text ? (
          text.level && (
            <StateBadge tone={text.level.tone}>{text.level.label}</StateBadge>
          )
        ) : (
          <StateBadge tone="unknown" icon={<IconQuestionMark size={14} />}>
            Unavailable
          </StateBadge>
        )}
      </ListTableCell>
      <ListTableCell>
        <div className={cx(styles.message, !text && styles.unknown)}>
          {text?.message ?? 'Event could not be loaded'}
        </div>
        <div className={styles.meta}>
          {text ? (
            text.origin && <span>{text.origin}</span>
          ) : (
            <span>{describeReason(entry)}</span>
          )}
          {hasRelated && (
            <DisclosureButton
              label="Find related"
              about={about}
              opened={showsRelated}
              controls={`${id}-related`}
              onClick={related.toggle}
            />
          )}
          <DisclosureButton
            label="Details"
            about={about}
            opened={showsDetails}
            controls={`${id}-details`}
            onClick={details.toggle}
          />
        </div>
        {hasRelated && showsRelated && (
          <div id={`${id}-related`} className={styles.panel}>
            <EvidencePivots entry={entry} />
          </div>
        )}
        {showsDetails && (
          <EvidenceDetails id={`${id}-details`} entry={entry} clock={clock} />
        )}
      </ListTableCell>
      <ListTableCell narrow={canRemove && canEdit ? 'half' : 'wide'}>
        <EvidenceNote
          caseId={caseId}
          entry={entry}
          about={about}
          canEdit={canEdit}
        />
      </ListTableCell>
      {canEdit && canRemove && (
        <ListTableCell narrow="corner">
          <RemoveEvidence caseId={caseId} entry={entry} about={about} />
        </ListTableCell>
      )}
    </ListTableRow>
  );
}
