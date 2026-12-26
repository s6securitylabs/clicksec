import { AlertThresholdType } from '@hyperdx/common-utils/dist/types';

import { IAlert } from '@/models/alert';
import { InvalidAlertError } from '@/tasks/checkAlerts/evaluationErrors';

export const doesExceedThreshold = (
  {
    threshold,
    thresholdType,
    thresholdMax,
  }: Pick<IAlert, 'thresholdType' | 'threshold' | 'thresholdMax'>,
  value: number,
) => {
  switch (thresholdType) {
    case AlertThresholdType.ABOVE:
      return value >= threshold;
    case AlertThresholdType.BELOW:
      return value < threshold;
    case AlertThresholdType.ABOVE_EXCLUSIVE:
      return value > threshold;
    case AlertThresholdType.BELOW_OR_EQUAL:
      return value <= threshold;
    case AlertThresholdType.EQUAL:
      return value === threshold;
    case AlertThresholdType.NOT_EQUAL:
      return value !== threshold;
    case AlertThresholdType.BETWEEN:
    case AlertThresholdType.NOT_BETWEEN:
      if (thresholdMax == null) {
        throw new InvalidAlertError(
          `thresholdMax is required for threshold type "${thresholdType}"`,
        );
      }
      return thresholdType === AlertThresholdType.BETWEEN
        ? value >= threshold && value <= thresholdMax
        : value < threshold || value > thresholdMax;
  }
};
