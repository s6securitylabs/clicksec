import type {
  DashboardSchema,
  PinnedFiltersValue,
  PresetDashboardFilter,
  SavedSearchSchema,
} from '@hyperdx/common-utils/dist/types';
import type mongoose from 'mongoose';
import type { z } from 'zod';

type ObjectId = mongoose.Types.ObjectId;

interface Stored {
  _id: ObjectId;
  id: string;
  team: ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

export interface Favorite extends Stored {
  user: ObjectId;
  resourceType: 'dashboard' | 'savedSearch';
  resourceId: string;
}

/** The filters a team keeps at the top for one source. */
export interface PinnedFilter extends Stored {
  source: ObjectId;
  fields: string[];
  filters: PinnedFiltersValue;
}

/** An extra filter on one of the built-in dashboards. */
export interface PresetFilter
  extends Stored,
    Omit<PresetDashboardFilter, 'id' | 'source'> {
  source: ObjectId;
}

export interface Dashboard
  extends Stored,
    Omit<z.infer<typeof DashboardSchema>, 'id'> {
  /** Raised by each save in the app. Missing on very old dashboards. */
  __v?: number;
  createdBy?: ObjectId;
  updatedBy?: ObjectId;
  /** Kept up to date from a file, which finds it by its name. */
  provisioned?: boolean;
}

/** What a caller may choose when it stores a dashboard. */
export type DashboardValues = Partial<
  Omit<Dashboard, keyof Stored | '__v' | 'provisioned'>
>;

export interface SavedSearch
  extends Stored,
    Omit<z.infer<typeof SavedSearchSchema>, 'id' | 'source' | 'alerts'> {
  source: ObjectId;
  createdBy?: ObjectId;
  updatedBy?: ObjectId;
}

/** What a caller may choose when it stores a saved search. */
export type SavedSearchValues = Omit<
  z.infer<typeof SavedSearchSchema>,
  'id' | 'alerts'
> & {
  createdBy?: string;
  updatedBy?: string;
};

/** Null when the person no longer exists. */
export type Author = { _id: ObjectId; email: string; name?: string } | null;

/** A record with the people who made and last changed it, not only their ids. */
export type WithAuthors<T> = Omit<T, 'createdBy' | 'updatedBy'> & {
  createdBy?: Author;
  updatedBy?: Author;
};

export interface Summary {
  id: string;
  name: string;
  tags?: string[];
}
