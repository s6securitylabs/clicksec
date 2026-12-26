import type mongoose from 'mongoose';

import type { ISource, ISourceInput } from '@/models/source';

// A plain Omit would merge the five kinds of source into one type.
type OmitFromEach<T, K extends PropertyKey> = T extends T ? Omit<T, K> : never;

// A type and not an interface, so that a source can be read field by field.
type Stored = {
  _id: mongoose.Types.ObjectId;
  id: string;
  team: string;
  connection: string;
  /** Raised by each save. Missing on very old sources. */
  __v?: number;
  createdAt?: Date;
  updatedAt?: Date;
};

/** Where a team's logs, traces, sessions or metrics are found in ClickHouse. */
export type Source = OmitFromEach<ISource, keyof Stored> & Stored;

/** What a caller may choose when it stores a source. */
export type SourceValues = OmitFromEach<ISourceInput, 'id' | 'team'>;

export type FieldMappings = NonNullable<
  Extract<Source, { kind: 'log' }>['fieldMappings']
>;
