import type { RequestHandler } from 'express';
import { performance } from 'perf_hooks';

import {
  recordOperationOutcome,
  setBusinessContext,
} from '@/utils/instrumentation';

/** Request SLIs use fixed operation names; identity belongs on the trace. */
export const caseRequestMetrics: RequestHandler = (req, res, next) => {
  setBusinessContext({
    teamId: req.user?.team?.toString(),
    userId: req.user?._id?.toString(),
  });
  const started = performance.now();
  res.once('finish', () => {
    const path: unknown = req.route?.path;
    const operation =
      typeof path === 'string' && path.endsWith('/export')
        ? 'cases.export'
        : ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
          ? 'cases.read'
          : 'cases.write';
    recordOperationOutcome({
      operation,
      outcome: res.statusCode < 400 ? 'success' : 'error',
      durationMs: performance.now() - started,
    });
  });
  next();
};
