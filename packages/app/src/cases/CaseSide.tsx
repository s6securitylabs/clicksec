import Link from 'next/link';
import type { ReactNode } from 'react';

import type { CaseSummary, CaseTimeline } from '@/cases/api';
import type { Clock } from '@/detections/useClock';
import { useSources } from '@/source';

import { CASE_STATUS_LABELS } from './caseStatus';
import { Facts } from './Facts';
import { getSeenSearch, getSeenValues } from './seenValues';

import styles from './Case.module.scss';

const VALUES_SHOWN = 8;
const MAX_REFERENCES = 500;

function SideCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.card} aria-label={title}>
      <h2 className={styles.cardTitle}>{title}</h2>
      {children}
    </section>
  );
}

function SeenInEvidence({ timeline }: { timeline: CaseTimeline }) {
  const { data: sources } = useSources();
  const fields = getSeenValues(timeline.entries);
  if (fields.length === 0) return null;
  return (
    <SideCard title="Seen in the evidence">
      {fields.map(({ label, values }) => (
        <div key={label}>
          <div className={styles.sub}>{label}</div>
          <ul className={styles.chips}>
            {values.slice(0, VALUES_SHOWN).map(seen => {
              const search = getSeenSearch(seen, sources);
              return (
                <li key={seen.value}>
                  {search ? (
                    <Link
                      href={search.href}
                      className={styles.chip}
                      title={`Search ${search.sourceName} for it`}
                    >
                      {seen.value}
                    </Link>
                  ) : (
                    <span className={styles.chip}>{seen.value}</span>
                  )}
                </li>
              );
            })}
            {values.length > VALUES_SHOWN && (
              <li className={styles.sub}>
                and {values.length - VALUES_SHOWN} more
              </li>
            )}
          </ul>
        </div>
      ))}
      <p className={styles.sub}>
        From the {timeline.resolved}{' '}
        {timeline.resolved === 1 ? 'event' : 'events'} that loaded. Pick a value
        to search for it.
      </p>
    </SideCard>
  );
}

/**
 * What people keep about the case. Later fields, such as an owner (#44), each
 * become a line under "About".
 */
export function CaseSide({
  caseDoc,
  timeline,
  clock,
  canEdit,
  holdsEvidence,
}: {
  caseDoc: CaseSummary;
  timeline?: CaseTimeline;
  clock: Clock;
  canEdit: boolean;
  holdsEvidence: boolean;
}) {
  const references =
    (caseDoc.evidence?.length ?? 0) + (caseDoc.findings?.length ?? 0);
  return (
    <aside className={styles.side} aria-label="About this investigation">
      <SideCard title="Summary">
        {caseDoc.summary ? (
          <p className={styles.summary}>{caseDoc.summary}</p>
        ) : (
          <p className={styles.sub}>
            No summary yet.{canEdit && ' Use Edit to write one.'}
          </p>
        )}
      </SideCard>
      {timeline && <SeenInEvidence timeline={timeline} />}
      <SideCard title="About">
        <Facts
          items={[
            ['Status', CASE_STATUS_LABELS[caseDoc.status]],
            [
              'Updated',
              caseDoc.updatedAt ? (
                <>
                  {clock.moment(caseDoc.updatedAt)}{' '}
                  <span className={styles.sub}>
                    {clock.zoneAt(caseDoc.updatedAt)}
                  </span>
                </>
              ) : null,
            ],
            ['Holds', `${references} of ${MAX_REFERENCES} events and findings`],
          ]}
        />
        {!holdsEvidence && (
          <p className={styles.sub}>
            This installation keeps findings only. Event evidence and editing
            are not available.
          </p>
        )}
      </SideCard>
    </aside>
  );
}
