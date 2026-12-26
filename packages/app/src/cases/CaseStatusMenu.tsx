import { Menu, UnstyledButton } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconChevronDown } from '@tabler/icons-react';

import { type CaseSummary, useUpdateCase } from '@/cases/api';

import {
  CASE_STATUS_LABELS,
  CASE_STATUSES,
  CaseStatusBadge,
} from './caseStatus';

import styles from './Case.module.scss';

export function CaseStatusMenu({ caseDoc }: { caseDoc: CaseSummary }) {
  const update = useUpdateCase(caseDoc._id);
  return (
    <Menu>
      <Menu.Target>
        <UnstyledButton
          className={styles.statusButton}
          aria-label={`Status: ${CASE_STATUS_LABELS[caseDoc.status]}. Change it`}
          disabled={update.isPending}
        >
          <CaseStatusBadge status={caseDoc.status}>
            <IconChevronDown size={14} />
          </CaseStatusBadge>
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        {CASE_STATUSES.map(status => (
          <Menu.Item
            key={status}
            disabled={status === caseDoc.status}
            onClick={() =>
              update.mutate(
                { status },
                {
                  onError: () =>
                    notifications.show({
                      color: 'red',
                      message:
                        'The status could not be changed. Try again when the server is available.',
                    }),
                },
              )
            }
          >
            {CASE_STATUS_LABELS[status]}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
