import Link from 'next/link';
import cx from 'classnames';
import { IconBellOff, IconMailX } from '@tabler/icons-react';

import { ListTableCell, ListTableRow } from '@/components/ListTable';
import { SOURCE_LABELS } from '@/detections/ruleRows';
import { RuleStatusBadge } from '@/detections/RuleStatusBadge';
import { describeFiring, describeInterval } from '@/detections/ruleText';
import type { useClock } from '@/detections/useClock';
import type { DetectionRow as Row } from '@/detections/useDetectionRows';

import styles from './DetectionRow.module.scss';

export function DetectionRow({
  row,
  clock,
}: {
  row: Row;
  clock: ReturnType<typeof useClock>;
}) {
  const { detection, source } = row;
  const firing = describeFiring(detection);
  const inARow = detection.numConsecutiveWindows ?? 1;

  return (
    <ListTableRow className={cx(!detection.enabled && styles.off)}>
      <ListTableCell narrow="half">
        <RuleStatusBadge status={row.status} muted={row.muted} />
      </ListTableCell>
      <ListTableCell>
        <div className={styles.name}>
          <Link href={`/detections/${row.id}`}>{row.name}</Link>
        </div>
        {row.muted && detection.silenced && (
          <div className={styles.sub}>
            <IconBellOff size={12} aria-hidden="true" /> Muted until{' '}
            {clock.format(detection.silenced.until)}
          </div>
        )}
      </ListTableCell>
      <ListTableCell>
        {firing.charAt(0).toUpperCase() + firing.slice(1)}
        <div className={styles.sub}>
          in {describeInterval(detection.interval)}
          {inARow > 1 && `, ${inARow} checks in a row`}
        </div>
      </ListTableCell>
      <ListTableCell label="Runs on">
        <span className={styles.source} title={SOURCE_LABELS[source.kind]}>
          {source.href ? (
            <Link href={source.href}>{source.label}</Link>
          ) : (
            source.label
          )}
        </span>
      </ListTableCell>
      <ListTableCell label="Notifies">
        {row.notifies ??
          (detection.enabled ? (
            <span className={styles.warning}>
              <IconBellOff size={14} aria-hidden="true" /> Nobody
            </span>
          ) : (
            <span className={styles.sub}>Nobody</span>
          ))}
        {row.undelivered && (
          <div
            className={styles.warning}
            title="The last message did not arrive, or may not have arrived. Open the detection to see why."
          >
            <IconMailX size={14} aria-hidden="true" /> Not delivered
          </div>
        )}
      </ListTableCell>
      <ListTableCell narrow="half" label="Version">
        {detection.version}
      </ListTableCell>
      <ListTableCell narrow="corner" label="Rule is">
        {detection.enabled ? 'On' : 'Off'}
      </ListTableCell>
    </ListTableRow>
  );
}
