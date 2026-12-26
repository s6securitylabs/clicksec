import { useState } from 'react';
import { Button } from '@mantine/core';

import type { CaseFinding } from '@/cases/api';
import type { Clock } from '@/detections/useClock';

import { FindingCard } from './FindingCard';
import { hasFired } from './findingText';

import styles from './Case.module.scss';

const SHOWN = 3;

/** By the check itself: a check can also count events from long before it. */
const getTime = ({ evaluatedAt, searchContext }: CaseFinding) =>
  evaluatedAt ? Date.parse(evaluatedAt) : searchContext.to;

export function CaseFindings({
  findings,
  clock,
}: {
  findings: CaseFinding[];
  clock: Clock;
}) {
  const [showsAll, setShowsAll] = useState(false);
  if (findings.length === 0) return null;
  const sorted = findings.toSorted(
    (a, b) =>
      Number(hasFired(b)) - Number(hasFired(a)) || getTime(b) - getTime(a),
  );
  const visible = showsAll ? sorted : sorted.slice(0, SHOWN);
  const hidden = findings.length - visible.length;
  // A rule can also be added here without having fired.
  const fired = findings.filter(hasFired).length;
  const title = fired > 0 ? 'What fired' : 'Findings';
  const isMixed = fired > 0 && fired < findings.length;

  return (
    <section className={styles.section} aria-label={title}>
      <div className={styles.sectionHead}>
        <h2 className={styles.sectionTitle}>{title}</h2>
        {findings.length > 1 && (
          <span className={styles.sub}>
            {findings.length} findings, {isMixed && 'those that fired on top, '}
            newest first
          </span>
        )}
      </div>
      {visible.map(finding => (
        <FindingCard
          key={
            finding.alertHistoryId ??
            `${finding.alertId}-${finding.searchContext.from}-${finding.searchContext.to}`
          }
          finding={finding}
          clock={clock}
        />
      ))}
      {hidden > 0 && (
        <Button
          variant="secondary"
          className={styles.showAll}
          onClick={() => setShowsAll(true)}
        >
          Show {hidden} more {hidden === 1 ? 'finding' : 'findings'}
        </Button>
      )}
    </section>
  );
}
