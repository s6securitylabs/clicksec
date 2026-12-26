import CoreModel from '@/models/singleNodeHotStorage';
import { type TeamId, toTeamId } from '@/storage/core';

const teamsWith = async (filter: object): Promise<TeamId[]> => {
  const found = await CoreModel.find(filter).select('teamId').lean();
  return found.map(({ teamId }) => toTeamId(teamId));
};

export const listTeamsWithHotStorage = () => teamsWith({});

/** Those with a change of the retention time that is not finished. */
export const listTeamsWithRetentionJob = () =>
  teamsWith({ 'value.job.status': { $in: ['active', 'blocked'] } });
