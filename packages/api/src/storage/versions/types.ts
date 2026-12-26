import type {
  IVersionHistory,
  VersionHistoryRecord,
} from '@/models/versionHistorySchema';

export type VersionKind = IVersionHistory['entityKind'];

/** The record whose versions are kept. It may have been deleted since. */
export type VersionedRecord<K extends VersionKind = VersionKind> = {
  kind: K;
  id: string;
};

export type VersionOf<K extends VersionKind> = Extract<
  IVersionHistory,
  { entityKind: K }
>;

type WithoutTeam<T> = T extends unknown ? Omit<T, 'team'> : never;
export type NewVersion = WithoutTeam<VersionHistoryRecord>;
