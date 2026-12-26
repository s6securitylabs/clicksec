import { useState } from 'react';
import { TextInput } from '@mantine/core';

type Props = {
  label: string;
  /** Lower-case noun used in the collision message, e.g. "source". */
  noun: string;
  value: string;
  /** Names of the sibling entries, excluding this one. */
  siblingNames: readonly string[];
  onCommit: (name: string) => void;
};

/**
 * Routes address sources and destinations by name. Typing one character at a
 * time can pass through a sibling's name ("a" → "ab" → "abc" next to "ab"), and
 * committing that intermediate name would make the two entries
 * indistinguishable, so the next keystroke would carry both entries' routes.
 * A colliding name is therefore held in the field, explained, and committed
 * only once it is unique again; blurring reverts to the last committed name.
 */
export default function EntryNameField({
  label,
  noun,
  value,
  siblingNames,
  onCommit,
}: Props) {
  const [pending, setPending] = useState<string | null>(null);
  return (
    <TextInput
      label={label}
      value={pending ?? value}
      maxLength={64}
      error={
        pending == null
          ? undefined
          : `Another ${noun} already uses this name. Routes keep "${value}" until the name is unique.`
      }
      onChange={event => {
        const next = event.currentTarget.value;
        if (siblingNames.includes(next)) {
          setPending(next);
          return;
        }
        setPending(null);
        onCommit(next);
      }}
      onBlur={() => setPending(null)}
    />
  );
}
