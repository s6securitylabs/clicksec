import { UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';

import styles from './Case.module.scss';

export function DisclosureButton({
  label,
  about,
  opened,
  controls,
  onClick,
}: {
  label: string;
  /** Says which one it is to a screen reader, as a list has many of them. */
  about: string;
  opened: boolean;
  controls: string;
  onClick: () => void;
}) {
  const Chevron = opened ? IconChevronDown : IconChevronRight;
  return (
    <UnstyledButton
      className={styles.disclosure}
      aria-expanded={opened}
      aria-controls={opened ? controls : undefined}
      aria-label={`${label}: ${about}`}
      onClick={onClick}
    >
      <Chevron size={12} aria-hidden="true" /> {label}
    </UnstyledButton>
  );
}
