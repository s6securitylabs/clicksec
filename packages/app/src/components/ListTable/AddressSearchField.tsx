import { useRef, useState } from 'react';
import { TextInput } from '@mantine/core';
import { useHotkeys } from '@mantine/hooks';
import { IconSearch } from '@tabler/icons-react';

import styles from './ListToolbar.module.scss';

/**
 * The search field above a list whose search is kept in the address.
 *
 * The address follows a moment later, and nuqs then hands back the text from
 * that moment. Letters typed since would be lost, so the field shows its own
 * text until the person leaves it.
 */
export function AddressSearchField({
  label,
  value,
  onChange,
  'data-testid': testId,
}: {
  label: string;
  value: string | null;
  onChange: (value: string | null) => void;
  'data-testid'?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  useHotkeys([['/', () => ref.current?.focus()]]);

  return (
    <TextInput
      ref={ref}
      aria-label={label}
      placeholder={label}
      leftSection={<IconSearch size={16} />}
      value={typed ?? value ?? ''}
      onChange={event => {
        const text = event.currentTarget.value;
        setTyped(text);
        onChange(text || null);
      }}
      onBlur={() => setTyped(null)}
      className={styles.search}
      data-testid={testId}
    />
  );
}
