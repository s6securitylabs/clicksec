import type {
  PresetDashboard,
  PresetDashboardFilter,
} from '@hyperdx/common-utils/dist/types';

import PresetFilterModel from '@/models/presetDashboardFilter';
import type { TeamId } from '@/storage/core';

import { toId, toRecord } from './records';
import type { PresetFilter } from './types';

export async function listPresetFilters(
  team: TeamId,
  source: string,
  presetDashboard: PresetDashboard,
): Promise<PresetFilter[]> {
  const found = await PresetFilterModel.find({
    team,
    source: toId(source),
    presetDashboard,
  });
  return found.map(filter => toRecord<PresetFilter>(filter));
}

export async function createPresetFilter(
  team: TeamId,
  filter: PresetDashboardFilter,
): Promise<PresetFilter> {
  return toRecord<PresetFilter>(
    await new PresetFilterModel({ ...filter, team }).save(),
  );
}

/** Null when the team has no such filter. */
export async function updatePresetFilter(
  team: TeamId,
  filter: PresetDashboardFilter,
): Promise<PresetFilter | null> {
  const key = { _id: toId(filter.id), team: toId(team) };
  const updated = await PresetFilterModel.findOneAndUpdate(
    key,
    { ...filter, ...key },
    { new: true },
  );
  return updated && toRecord<PresetFilter>(updated);
}

/** Null when the team has no such filter on that dashboard. */
export async function deletePresetFilter(
  team: TeamId,
  presetDashboard: PresetDashboard,
  id: string,
): Promise<PresetFilter | null> {
  const deleted = await PresetFilterModel.findOneAndDelete({
    _id: toId(id),
    team,
    presetDashboard,
  });
  return deleted && toRecord<PresetFilter>(deleted);
}
