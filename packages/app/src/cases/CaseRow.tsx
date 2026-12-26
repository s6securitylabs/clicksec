import Link from 'next/link';
import cx from 'classnames';

import type { CaseSummary } from '@/cases/api';
import { ListTableCell, ListTableRow } from '@/components/ListTable';
import type { Clock } from '@/detections/useClock';

import { CaseStatusBadge } from './caseStatus';

import styles from './CaseRow.module.scss';

const RULES_SHOWN = 2;

export function CaseRow({
  item,
  clock,
  showEvidence,
}: {
  item: CaseSummary;
  clock: Clock;
  showEvidence: boolean;
}) {
  const evidence = item.evidence?.length ?? 0;
  const rules = Array.from(
    new Set((item.findings ?? []).map(finding => finding.name)),
  );
  const more = rules.length - RULES_SHOWN;

  return (
    <ListTableRow
      className={cx(item.status === 'closed' && styles.closed)}
      data-testid={`case-row-${item._id}`}
    >
      <ListTableCell narrow="half">
        <CaseStatusBadge status={item.status} />
      </ListTableCell>
      <ListTableCell>
        <div className={styles.name}>
          <Link href={`/cases/${item._id}`}>{item.name}</Link>
        </div>
        {item.summary && <div className={styles.summary}>{item.summary}</div>}
      </ListTableCell>
      <ListTableCell label="Findings">
        {rules.length > 0 ? (
          <>
            {rules.slice(0, RULES_SHOWN).map(rule => (
              <div key={rule} className={styles.rule}>
                {rule}
              </div>
            ))}
            {more > 0 && <div className={styles.sub}>and {more} more</div>}
          </>
        ) : (
          <span className={styles.sub}>None</span>
        )}
      </ListTableCell>
      {showEvidence && (
        <ListTableCell narrow="half" label="Evidence">
          {evidence} {evidence === 1 ? 'event' : 'events'}
        </ListTableCell>
      )}
      <ListTableCell narrow="corner" label="Updated">
        {clock.format(item.updatedAt)}
      </ListTableCell>
    </ListTableRow>
  );
}
