import FavoriteModel from '@/models/favorite';
import type { TeamId } from '@/storage/core';

import { toId, toRecord } from './records';
import type { Favorite } from './types';

type Resource = Pick<Favorite, 'resourceType' | 'resourceId'>;

const keyOf = (
  team: TeamId,
  user: string,
  { resourceType, resourceId }: Resource,
) => ({ user: toId(user), team: toId(team), resourceType, resourceId });

export async function listFavorites(
  team: TeamId,
  user: string,
): Promise<Favorite[]> {
  const found = await FavoriteModel.find({ user: toId(user), team });
  return found.map(favorite => toRecord<Favorite>(favorite));
}

/** Returns the one that is there already if it was added before. */
export async function addFavorite(
  team: TeamId,
  user: string,
  resource: Resource,
): Promise<Favorite> {
  const key = keyOf(team, user, resource);
  return toRecord<Favorite>(
    await FavoriteModel.findOneAndUpdate(key, key, { upsert: true, new: true }),
  );
}

export async function removeFavorite(
  team: TeamId,
  user: string,
  resource: Resource,
): Promise<void> {
  await FavoriteModel.deleteOne(keyOf(team, user, resource));
}
