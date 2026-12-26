import type express from 'express';

import {
  LifecycleOperatorRequiredError,
  PipelineLifecycleSelectedError,
} from '@/lifecycle/pipelineLifecycleMutationService';
import { PipelineLifecycleStoreError } from '@/lifecycle/pipelineLifecycleStore';
import { PipelineDrainRequiredError } from '@/pipelines/queueLifecycleService';

export const sendDrainRequiredConflict = (
  error: unknown,
  res: express.Response,
) => {
  if (error instanceof LifecycleOperatorRequiredError) {
    res.status(error.status).json({
      message: error.message,
      reason: error.reason,
    });
    return true;
  }
  if (error instanceof PipelineLifecycleSelectedError) {
    res.status(202).json({
      message: error.message,
      reason: error.reason,
      operation: error.operation,
    });
    return true;
  }
  if (error instanceof PipelineLifecycleStoreError) {
    res.status(error.status).json({
      message: error.message,
      reason: error.reason,
    });
    return true;
  }
  if (error instanceof PipelineDrainRequiredError) {
    res.status(409).json({
      message: error.message,
      reason: error.reason,
    });
    return true;
  }
  return false;
};
