import type { Types } from 'mongoose';

import type { ActiveRollout } from '@/fleet/fleetConfigSchema';

export type RolloutMember = NonNullable<ActiveRollout['members']>[number];
export type EnrollmentIdentity = {
  instanceUid: string | Buffer;
  enrollmentId?: string;
  _id?: Types.ObjectId;
};

export const isRolloutMember = (
  agent: EnrollmentIdentity,
  members: RolloutMember[] | undefined,
): boolean => {
  const uid = Buffer.isBuffer(agent.instanceUid)
    ? agent.instanceUid.toString('hex')
    : agent.instanceUid;
  const enrollmentId = agent.enrollmentId ?? agent._id?.toString();
  return (
    enrollmentId != null &&
    members != null &&
    members.some(
      member =>
        member.instanceUid === uid && member.enrollmentId === enrollmentId,
    )
  );
};

export const sameRolloutSelector = (
  left: ActiveRollout['selector'],
  right: ActiveRollout['selector'],
): boolean =>
  left.role === right.role &&
  Object.keys(left.labels ?? {}).length ===
    Object.keys(right.labels ?? {}).length &&
  Object.entries(left.labels ?? {}).every(
    ([key, value]) =>
      new Map(Object.entries(right.labels ?? {})).get(key) === value,
  );
