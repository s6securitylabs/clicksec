import { isPlainObject } from 'lodash';

const clean = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    // An empty object in a list keeps its place.
    return value.map(item =>
      isPlainObject(item) ? (clean(item) ?? {}) : clean(item),
    );
  }
  if (!isPlainObject(value)) return value;
  const kept = Object.entries(value as object)
    .map(([key, item]) => [key, clean(item)] as const)
    .filter(([, item]) => item !== undefined);
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
};

/**
 * A copy without the fields that hold an empty object. Some of our replies
 * have always left these out, because Mongoose does so when it writes JSON.
 */
export const dropEmptyObjects = <T extends object>(record: T): T =>
  // Only optional fields can hold an empty object, so the type stays the same.
  (clean(record) ?? {}) as T;
