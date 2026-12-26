import { classifyAgent } from '@/fleet/agentStatus';
import { AgentModel, type IAgent } from '@/models/agent';
import {
  FleetConfigModel,
  type FleetRollout,
  type IFleetConfig,
} from '@/models/fleetConfig';
import { setBusinessContext, withSpan } from '@/utils/instrumentation';

class RolloutEvidenceChanged extends Error {}

/** Commit LKG only while every observed enrollment and proof still exists. */
export const reconcileHealthyRollout = async (
  current: Pick<IFleetConfig, '_id' | 'team' | 'version'>,
  rollout: FleetRollout,
  observed: IAgent[],
  clock: () => Date = () => new Date(),
): Promise<boolean> => {
  setBusinessContext({ teamId: current.team.toString() });
  return withSpan('fleet.rollout.reconcile', async span => {
    const members = rollout.members;
    if (rollout.id == null || members == null || members.length === 0)
      return false;
    const byEnrollment = new Map(
      observed.map(agent => [agent._id.toString(), agent]),
    );
    // The caller also checks image upgrade completion. Its extra predicates
    // are time-independent functions of the fenced fields below; any future
    // time-dependent upgrade predicate must also be rechecked here.
    const requireFreshEvidence = (now: Date) => {
      for (const member of members) {
        const agent = byEnrollment.get(member.enrollmentId);
        if (
          agent == null ||
          agent.configVersion !== rollout.toVersion ||
          agent.desiredRolloutId !== rollout.id ||
          agent.offeredRolloutId !== rollout.id ||
          classifyAgent(agent, now, rollout.at).rollout !== 'applied'
        ) {
          throw new RolloutEvidenceChanged();
        }
      }
    };
    span.setAttributes({
      'hyperdx.fleet.target_count': members.length,
      'hyperdx.fleet.to_version': rollout.toVersion,
    });
    const session = await FleetConfigModel.db.startSession();
    try {
      await session.withTransaction(
        async () => {
          requireFreshEvidence(clock());
          for (const member of members) {
            const agent = byEnrollment.get(member.enrollmentId);
            if (agent == null || agent.instanceUid !== member.instanceUid) {
              throw new RolloutEvidenceChanged();
            }
            // A real write holds the enrollment through commit. Comparing all
            // classification evidence avoids timestamp-only and no-op CAS races.
            // Keep timestamps unchanged: this is not a new agent observation.
            const fenced = await AgentModel.updateOne(
              {
                _id: member.enrollmentId,
                team: current.team,
                instanceUid: member.instanceUid,
                createdAt: agent.createdAt,
                lastSeen: agent.lastSeen,
                configVersion: agent.configVersion,
                desiredRolloutId: rollout.id,
                offeredRolloutId: rollout.id,
                offeredHash: agent.offeredHash,
                offeredAt: agent.offeredAt,
                health: agent.health ?? { $exists: false },
                remoteConfigStatus: agent.remoteConfigStatus ?? {
                  $exists: false,
                },
                agentDescription: agent.agentDescription ?? { $exists: false },
              },
              { $inc: { __v: 1 } },
              { session, timestamps: false, runValidators: true },
            );
            if (fenced.modifiedCount !== 1) throw new RolloutEvidenceChanged();
          }
          // Contact and health can expire without a database write while the
          // transaction runs. Recheck age after acquiring every member fence.
          requireFreshEvidence(clock());
          const updated = await FleetConfigModel.updateOne(
            {
              _id: current._id,
              team: current.team,
              version: current.version,
              'activeRollout.id': rollout.id,
              'activeRollout.fromVersion': rollout.fromVersion,
              'activeRollout.toVersion': rollout.toVersion,
              'activeRollout.at': rollout.at,
              // Preserve member schema field order: Mongo compares embedded
              // documents (and the cohort array) exactly for this fence.
              'activeRollout.members': members.map(
                ({ instanceUid, enrollmentId }) => ({
                  instanceUid,
                  enrollmentId,
                }),
              ),
            },
            {
              $set: { lastKnownGoodVersion: rollout.toVersion },
              $unset: { activeRollout: 1 },
            },
            { session, runValidators: true },
          );
          if (updated.modifiedCount !== 1) throw new RolloutEvidenceChanged();
          // The fleet write may itself wait on another transaction. Expiry
          // still aborts both the fleet update and all enrollment fences.
          requireFreshEvidence(clock());
        },
        { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
      );
      span.setAttribute('hyperdx.fleet.reconciled', true);
      return true;
    } catch (error) {
      if (!(error instanceof RolloutEvidenceChanged)) throw error;
      span.setAttribute('hyperdx.fleet.reconciled', false);
      return false;
    } finally {
      await session.endSession();
    }
  });
};
