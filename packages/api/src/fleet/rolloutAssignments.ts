import { type ClientSession, Types } from 'mongoose';

import { AgentModel } from '@/models/agent';
import {
  FleetConfigModel,
  type FleetRollout,
  type IFleetConfig,
} from '@/models/fleetConfig';
import { BaseError, StatusCode } from '@/utils/errors';

const conflict = () =>
  new BaseError(
    'FleetConfigVersionConflict',
    StatusCode.CONFLICT,
    true,
    'Fleet rollout or enrollment changed while assigning targets',
  );

/** Freeze intent and the active cohort together; a failed start assigns nobody. */
export const persistRolloutAssignments = async (
  current: IFleetConfig,
  buildRollout: (session: ClientSession) => Promise<FleetRollout>,
  allowMissingMembers: boolean,
) => {
  const session = await FleetConfigModel.db.startSession();
  try {
    let result: IFleetConfig | undefined;
    await session.withTransaction(
      async () => {
        const activeRollout = await buildRollout(session);
        const guard = current.activeRollout;
        const updated = await FleetConfigModel.findOneAndUpdate(
          {
            _id: current._id,
            team: current.team,
            version: current.version,
            ...(guard == null
              ? { activeRollout: { $exists: false } }
              : {
                  'activeRollout.id': guard.id ?? { $exists: false },
                  'activeRollout.fromVersion': guard.fromVersion,
                  'activeRollout.toVersion': guard.toVersion,
                  'activeRollout.at': guard.at,
                }),
          },
          { $set: { activeRollout } },
          { new: true, runValidators: true, session },
        );
        if (updated == null) throw conflict();
        const members = activeRollout.members;
        if (members == null || members.length === 0) throw conflict();
        const assigned = await AgentModel.bulkWrite(
          members.map(member => ({
            updateOne: {
              filter: {
                _id: new Types.ObjectId(member.enrollmentId),
                team: current.team,
                instanceUid: member.instanceUid,
              },
              update: {
                $set: {
                  desiredConfigVersion: activeRollout.toVersion,
                  desiredRolloutId: activeRollout.id,
                },
              },
            },
          })),
          { session },
        );
        // Recovery preserves missing members in the cohort; it must never assign
        // a replacement enrollment that happens to reuse an instance UID.
        if (!allowMissingMembers && assigned.matchedCount !== members.length)
          throw conflict();
        result = updated;
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
    );
    if (result == null) throw conflict();
    return result;
  } finally {
    await session.endSession();
  }
};
