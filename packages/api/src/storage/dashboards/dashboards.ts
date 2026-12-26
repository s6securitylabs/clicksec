// The authors are read through the user model, so it has to be loaded.
import '@/models/user';

import { escapeRegExp } from 'lodash';

import DashboardModel, { type DashboardDocument } from '@/models/dashboard';
import { RevisionConflictError, type TeamId } from '@/storage/core';

import { AUTHORS, toId, toRecord } from './records';
import type { Dashboard, DashboardValues, Summary, WithAuthors } from './types';

type Tile = Dashboard['tiles'][number];

// Tiles are returned as they are stored, empty objects included.
const toDashboard = (document: DashboardDocument) =>
  toRecord<Dashboard>(document, { keepEmpty: true });

const toDashboardWithAuthors = (document: DashboardDocument) =>
  toRecord<WithAuthors<Dashboard>>(document, { keepEmpty: true });

/** By name, from Z to A. */
export async function listDashboards(team: TeamId): Promise<Dashboard[]> {
  const found = await DashboardModel.find({ team }).sort({ name: -1 });
  return found.map(toDashboard);
}

export async function listDashboardsWithAuthors(
  team: TeamId,
): Promise<WithAuthors<Dashboard>[]> {
  const found = await DashboardModel.find({ team }).populate(AUTHORS);
  return found.map(toDashboardWithAuthors);
}

/** Those with this text in their name, in any case, and with all these tags. */
export async function searchDashboards(
  team: TeamId,
  { text, tags, limit }: { text?: string; tags?: string[]; limit: number },
): Promise<Summary[]> {
  const found = await DashboardModel.find({
    team,
    ...(text ? { name: { $regex: escapeRegExp(text), $options: 'i' } } : {}),
    ...(tags?.length ? { tags: { $all: tags } } : {}),
  })
    .select({ name: 1, tags: 1 })
    .limit(limit)
    .lean();
  return found.map(({ _id, name, tags }) => ({
    id: _id.toString(),
    name,
    tags,
  }));
}

export async function listDashboardTags(team: TeamId): Promise<string[]> {
  const found = await DashboardModel.aggregate<{ _id: string }>([
    { $match: { team: toId(team) } },
    { $unwind: '$tags' },
    { $group: { _id: '$tags' } },
  ]);
  return found.map(tag => tag._id);
}

export async function getDashboard(
  team: TeamId,
  id: string,
): Promise<Dashboard | null> {
  const found = await DashboardModel.findOne({ _id: id, team });
  return found && toDashboard(found);
}

export async function getDashboardWithAuthors(
  team: TeamId,
  id: string,
): Promise<WithAuthors<Dashboard> | null> {
  const found = await DashboardModel.findOne({ _id: id, team }).populate(
    AUTHORS,
  );
  return found && toDashboardWithAuthors(found);
}

export const dashboardExists = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  (await DashboardModel.exists({ _id: id, team })) !== null;

/** Those of the ids that are dashboards of the team. */
export async function findDashboardIds(
  team: TeamId,
  ids: string[],
): Promise<string[]> {
  const found = await DashboardModel.find(
    { team, _id: { $in: ids } },
    { _id: 1 },
  ).lean();
  return found.map(({ _id }) => _id.toString());
}

export const createDashboard = async (
  team: TeamId,
  values: DashboardValues,
): Promise<Dashboard> =>
  toDashboard(await new DashboardModel({ ...values, team }).save());

/**
 * Change these fields and leave the revision as it is. Null when the team has
 * no such dashboard.
 */
export async function updateDashboard(
  team: TeamId,
  id: string,
  values: DashboardValues,
): Promise<Dashboard | null> {
  const updated = await DashboardModel.findOneAndUpdate(
    { _id: id, team },
    { $set: values },
    { new: true },
  );
  return updated && toDashboard(updated);
}

/**
 * Change these fields and raise the revision. With an expected revision, throws
 * RevisionConflictError if the dashboard now has another one. Null when the
 * team has no such dashboard.
 */
export async function reviseDashboard(
  team: TeamId,
  id: string,
  values: DashboardValues,
  expectedRevision?: number,
): Promise<Dashboard | null> {
  const updated = await DashboardModel.findOneAndUpdate(
    {
      _id: id,
      team,
      ...(expectedRevision === undefined
        ? {}
        : expectedRevision === 0
          ? { $or: [{ __v: 0 }, { __v: { $exists: false } }] }
          : { __v: expectedRevision }),
    },
    { $set: values, $inc: { __v: 1 } },
    { new: true },
  );
  if (updated) return toDashboard(updated);
  if (expectedRevision !== undefined && (await dashboardExists(team, id))) {
    throw new RevisionConflictError();
  }
  return null;
}

/**
 * Replace one tile, found by its id at the moment of writing, and change these
 * fields with it. Null when the dashboard or the tile is gone.
 */
export async function replaceDashboardTile(
  team: TeamId,
  id: string,
  tileId: string,
  tile: Tile,
  values: Pick<DashboardValues, 'name' | 'tags'>,
): Promise<Dashboard | null> {
  const updated = await DashboardModel.findOneAndUpdate(
    { _id: id, team, 'tiles.id': tileId },
    { $set: { ...values, 'tiles.$': tile } },
    { new: true },
  );
  return updated && toDashboard(updated);
}

/** False when the team has no such dashboard. */
export const deleteDashboard = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  (await DashboardModel.findOneAndDelete({ _id: id, team })) !== null;

/** Whether a person made a dashboard with this name. */
export const userDashboardExists = async (
  team: TeamId,
  name: string,
): Promise<boolean> =>
  (await DashboardModel.exists({
    name,
    team,
    provisioned: { $ne: true },
  })) !== null;

/** Add or replace the provisioned dashboard with this name. True when added. */
export async function saveProvisionedDashboard(
  team: TeamId,
  name: string,
  values: {
    [Field in
      | 'tiles'
      | 'tags'
      | 'filters'
      | 'savedQuery'
      | 'savedQueryLanguage'
      | 'savedFilterValues'
      | 'containers']: Dashboard[Field] | null;
  },
): Promise<boolean> {
  const previous = await DashboardModel.findOneAndUpdate(
    { name, team, provisioned: true },
    { $set: values, $setOnInsert: { name, team, provisioned: true } },
    { upsert: true, new: false },
  );
  return previous === null;
}
