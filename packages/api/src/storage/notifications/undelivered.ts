import mongoose from 'mongoose';

import Alert from '@/models/alert';
import type { TeamId } from '@/storage/core';

import { DeliveryModel } from './model';
import { ALERT_SOURCE } from './problems';

/** A message that waits for its first try is normal and not among these. */
const HELD_UP = [
  { state: { $in: ['failed', 'uncertain'] } },
  { state: 'queued', attempts: { $gt: 0 } },
  { state: 'sending', attempts: { $gt: 1 } },
  // It has not been tried, because an earlier message of the same problem does
  // not get through. The sender then moves its time, see claimDelivery. Every
  // message is due when it is written; one that is planned for later from the
  // start would need a mark of its own to be left out here.
  { state: 'queued', $expr: { $gt: ['$nextAttemptAt', '$createdAt'] } },
];

/**
 * The alerts of a team whose newest message did not arrive, or is not known to
 * have arrived, on at least one channel. All messages of one check count as the
 * newest, because they are written at the same time.
 *
 * One query for all alerts. For each it reads one index entry and then the
 * messages of one check, however many older ones there are.
 */
export async function listUndeliveredAlerts(
  team: TeamId,
): Promise<Set<string>> {
  const teamId = new mongoose.Types.ObjectId(team);
  const join = {
    from: DeliveryModel.collection.name,
    localField: 'source',
    foreignField: 'source',
  };
  const alerts = await Alert.aggregate<{ _id: mongoose.Types.ObjectId }>([
    { $match: { team: teamId } },
    {
      $project: { source: { $concat: [ALERT_SOURCE, { $toString: '$_id' }] } },
    },
    {
      $lookup: {
        ...join,
        pipeline: [
          // A message that is no longer needed hides how the one before ended.
          { $match: { team: teamId, state: { $ne: 'cancelled' } } },
          { $sort: { createdAt: -1 } },
          { $limit: 1 },
          { $project: { createdAt: 1 } },
        ],
        as: 'newest',
      },
    },
    { $unwind: '$newest' },
    {
      $lookup: {
        ...join,
        let: { newest: '$newest.createdAt' },
        pipeline: [
          {
            $match: {
              team: teamId,
              $expr: { $eq: ['$createdAt', '$$newest'] },
              $or: HELD_UP,
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: 'heldUp',
      },
    },
    { $match: { heldUp: { $ne: [] } } },
    { $project: { _id: 1 } },
  ]);
  return new Set(alerts.map(({ _id }) => _id.toString()));
}
