import type { PipelineLifecycleState } from '@/lifecycle/pipelineLifecycleSchema';

type AdvanceGuardInput = {
  cancelRequested: boolean;
  originalDeadline: Date;
  horizon: {
    earliestRequiredAt?: string | Date;
    retentionMs?: number;
    safetyMarginMs?: number;
  };
};

export const lifecycleAdvanceBlock = (
  input: AdvanceGuardInput,
  now = new Date(),
): Extract<
  PipelineLifecycleState,
  'cancelling' | 'irrecoverable_data_loss'
> | null => {
  if (input.cancelRequested) return 'cancelling';
  if (input.originalDeadline.getTime() <= now.getTime()) {
    return 'irrecoverable_data_loss';
  }
  const earliest = new Date(input.horizon.earliestRequiredAt ?? '').getTime();
  const retentionMs = input.horizon.retentionMs;
  const safetyMarginMs = input.horizon.safetyMarginMs;
  if (
    !Number.isFinite(earliest) ||
    !Number.isFinite(retentionMs) ||
    !Number.isFinite(safetyMarginMs) ||
    (retentionMs ?? 0) <= (safetyMarginMs ?? 0) ||
    earliest + (retentionMs ?? 0) - (safetyMarginMs ?? 0) <= now.getTime()
  ) {
    return 'irrecoverable_data_loss';
  }
  return null;
};
