import { AsyncLocalStorage } from 'node:async_hooks';

import type { NextFunction, Request, Response } from 'express';

import { whenDone } from '@/requestLimit';

/** The person for whom the API is working, in everything their request starts. */
export type QueryCaller = {
  person: string;
  teamId: string;
  /** Ends when their answer has been sent, or when they leave. */
  signal: () => AbortSignal;
  /** Their request holds a place already, see queryPlace.ts. If its other queries
   * waited for one too, many such requests could wait for each other. */
  hasPlace?: boolean;
};

const callers = new AsyncLocalStorage<QueryCaller>();

/** Continues a request of somebody whose sign-in or key has been checked. */
export function continueAsCaller(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  let signal: AbortSignal | undefined;
  callers.run(
    {
      person: String(req.user?._id),
      teamId: String(req.user?.team),
      // Made only when it is needed: most requests send no query.
      signal: () => {
        if (!signal) {
          const controller = new AbortController();
          signal = controller.signal;
          whenDone(res, () => controller.abort());
        }
        return signal;
      },
    },
    () => next(),
  );
}

/** Nobody for alerts, Collectors and our own workers. */
export const queryCaller = () => callers.getStore();
