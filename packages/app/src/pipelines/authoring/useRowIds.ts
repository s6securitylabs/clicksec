import { useState } from 'react';

/**
 * Stable React keys for an editable list whose entries carry no id.
 *
 * Content-derived keys look tempting here and are wrong: renaming a source
 * changes its key, which unmounts and remounts the row, so the input loses
 * focus after the first keystroke. Index keys avoid that but mis-associate
 * rows across a reorder or a removal.
 *
 * Ids are therefore held in state and only adjusted when the list length
 * changes, so an edit that rewrites an entry in place keeps its identity.
 */
export const useRowIds = (length: number): number[] => {
  const [ids, setIds] = useState<number[]>(() =>
    Array.from({ length }, (_, index) => index),
  );

  if (ids.length !== length) {
    // Adjusting state during render is the supported React pattern for
    // deriving from props; it re-renders immediately without an effect.
    setIds(current => {
      if (current.length === length) return current;
      const next = current.slice(0, length);
      let seed = Math.max(-1, ...current) + 1;
      while (next.length < length) next.push((seed += 1));
      return next;
    });
  }

  return ids.length === length
    ? ids
    : Array.from({ length }, (_, index) => index);
};
