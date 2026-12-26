import type { RequestHandler } from 'express';

import { whenDone } from '@/requestLimit';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import { queryCaller } from '@/utils/queryCaller';
import { takeQueryPlace } from '@/utils/queryPlaces';

const reads = getCounter('hyperdx.clicksec.managed_proxy_capacity', {
  description: 'Browser read scheduling by bounded outcome.',
});

/** Lets a query of the web page wait for its turn, see queryPlaces.ts. */
export const queryPlace: RequestHandler = async (req, res, next) => {
  const connection = req._hdx_connection;
  const limit = req._hdx_managed_query_limits?.maxConcurrentQueries;
  if (!connection || (req._hdx_managed_database && limit == null))
    return res.sendStatus(503);
  const person = req.user?._id?.toString();
  setBusinessContext({ teamId: req.user?.team?.toString(), userId: person });
  const caller = new AbortController();
  whenDone(res, () => caller.abort());
  try {
    const release = await takeQueryPlace({
      host: connection.host,
      person: person ?? '',
      ...(req._hdx_managed_database && limit != null
        ? { managedReader: { username: connection.username, limit } }
        : {}),
      signal: caller.signal,
    });
    if (caller.signal.aborted) return release();
    caller.signal.addEventListener('abort', release, { once: true });
    const asking = queryCaller();
    if (asking) asking.hasPlace = true;
    reads.add(1, { outcome: 'admitted' });
    next();
  } catch (error) {
    const left = caller.signal.aborted;
    reads.add(1, { outcome: left ? 'cancelled' : 'capacity' });
    if (left || res.destroyed) return;
    res.set('Retry-After', '1');
    res.status(503).json({
      message: error instanceof Error ? error.message : 'No query capacity',
    });
  }
};
