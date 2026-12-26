// The authors are read through the user model, so it has to be loaded.
import '@/models/user';

import { SavedSearch as SavedSearchModel } from '@/models/savedSearch';
import type { TeamId } from '@/storage/core';

import { AUTHORS, toId, toRecord } from './records';
import type {
  SavedSearch,
  SavedSearchValues,
  Summary,
  WithAuthors,
} from './types';

type SavedSearchDocument = InstanceType<typeof SavedSearchModel>;

const toSavedSearch = (document: SavedSearchDocument) =>
  toRecord<SavedSearch>(document, { keepEmpty: true });

const toSavedSearchWithAuthors = (document: SavedSearchDocument) =>
  toRecord<WithAuthors<SavedSearch>>(document, { keepEmpty: true });

/** One page, oldest first. */
export async function listSavedSearches(
  team: TeamId,
  { offset, limit }: { offset: number; limit: number },
): Promise<SavedSearch[]> {
  const found = await SavedSearchModel.find({ team })
    .sort({ _id: 1 })
    .skip(offset)
    .limit(limit);
  return found.map(toSavedSearch);
}

export const countSavedSearches = (team: TeamId): Promise<number> =>
  SavedSearchModel.countDocuments({ team }).exec();

export async function listSavedSearchesWithAuthors(
  team: TeamId,
): Promise<WithAuthors<SavedSearch>[]> {
  const found = await SavedSearchModel.find({ team }).populate(AUTHORS);
  return found.map(toSavedSearchWithAuthors);
}

export async function listSavedSearchSummaries(
  team: TeamId,
): Promise<Summary[]> {
  const found = await SavedSearchModel.find({ team }, 'name tags').lean();
  return found.map(({ _id, name, tags }) => ({
    id: _id.toString(),
    name,
    tags,
  }));
}

export async function listSavedSearchTags(team: TeamId): Promise<string[]> {
  const found = await SavedSearchModel.aggregate<{ _id: string }>([
    { $match: { team: toId(team) } },
    { $unwind: '$tags' },
    { $group: { _id: '$tags' } },
  ]);
  return found.map(tag => tag._id);
}

export async function getSavedSearch(
  team: TeamId,
  id: string,
): Promise<SavedSearch | null> {
  const found = await SavedSearchModel.findOne({ _id: id, team });
  return found && toSavedSearch(found);
}

export async function getSavedSearchWithAuthors(
  team: TeamId,
  id: string,
): Promise<WithAuthors<SavedSearch> | null> {
  const found = await SavedSearchModel.findOne({ _id: id, team }).populate(
    AUTHORS,
  );
  return found && toSavedSearchWithAuthors(found);
}

export const createSavedSearch = async (
  team: TeamId,
  values: SavedSearchValues,
): Promise<SavedSearch> =>
  toSavedSearch(await SavedSearchModel.create({ ...values, team }));

/** Null when the team has no such saved search. */
export async function updateSavedSearch(
  team: TeamId,
  id: string,
  values: SavedSearchValues,
): Promise<SavedSearch | null> {
  const updated = await SavedSearchModel.findOneAndUpdate(
    { _id: id, team },
    { ...values, team },
    { new: true },
  );
  return updated && toSavedSearch(updated);
}

/** False when the team has no such saved search. */
export const deleteSavedSearch = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  (await SavedSearchModel.deleteOne({ _id: id, team })).deletedCount > 0;
