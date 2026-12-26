import { PipelineLifecycleOperationModel } from '@/models/pipelineLifecycleOperation';

export async function claimArchiveExport(workerId: string, now: Date) {
  const leaseAvailable = {
    $or: [{ lease: { $exists: false } }, { 'lease.expiresAt': { $lte: now } }],
  };
  const candidate = await PipelineLifecycleOperationModel.findOne({
    kind: 'export',
    'horizon.profile': { $ne: 'native-snapshot' },
    active: true,
    state: { $in: ['requested', 'recovering', 'applying'] },
    ...leaseAvailable,
  }).sort({ createdAt: 1 });
  if (candidate == null) return null;
  const nextVersion =
    candidate.state === 'applying'
      ? candidate.stateVersion
      : candidate.stateVersion + 1;
  return PipelineLifecycleOperationModel.findOneAndUpdate(
    {
      _id: candidate._id,
      'horizon.profile': { $ne: 'native-snapshot' },
      active: true,
      state: candidate.state,
      stateVersion: candidate.stateVersion,
      ...leaseAvailable,
    },
    {
      $set: {
        state: 'applying',
        stateVersion: nextVersion,
        'lease.owner': workerId,
        'lease.expiresAt': new Date(now.getTime() + 120000),
      },
      $inc: { 'lease.attempt': 1, 'horizon.exportAttempts': 1 },
      ...(candidate.state === 'applying'
        ? {}
        : {
            $push: {
              history: {
                from: candidate.state,
                to: 'applying',
                stateVersion: nextVersion,
                at: now,
                actor: candidate.actor,
                reason:
                  'Materializing and verifying the recorded bounded archive',
              },
            },
          }),
    },
    { new: true, runValidators: true },
  );
}
