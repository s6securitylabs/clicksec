import type mongoose from 'mongoose';

import PinnedFilterModel from '@/models/pinnedFilter';
import type { TeamId } from '@/storage/core';

import { toId, toRecord } from './records';
import type { PinnedFilter } from './types';

// A source with nothing pinned has empty filters, and they must stay there.
const toPinnedFilter = (document: mongoose.Document) =>
  toRecord<PinnedFilter>(document, { keepEmpty: true });

export async function getPinnedFilter(
  team: TeamId,
  source: string,
): Promise<PinnedFilter | null> {
  const found = await PinnedFilterModel.findOne({ team, source: toId(source) });
  return found && toPinnedFilter(found);
}

/** Stores the first one for a source, and replaces it after that. */
export async function savePinnedFilter(
  team: TeamId,
  source: string,
  { fields, filters }: Pick<PinnedFilter, 'fields' | 'filters'>,
): Promise<PinnedFilter> {
  const key = { team: toId(team), source: toId(source) };
  return toPinnedFilter(
    await PinnedFilterModel.findOneAndUpdate(
      key,
      { ...key, fields, filters },
      { upsert: true, new: true },
    ),
  );
}
