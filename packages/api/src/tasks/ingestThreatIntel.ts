import { serializeError } from 'serialize-error';

import { THREAT_INTEL } from '@/config';
import type { HdxTask, IngestThreatIntelTaskArgs } from '@/tasks/types';
import type { IngestProgress } from '@/threatIntel/indicators';
import { ListingTracker } from '@/threatIntel/listings';
import { ingestMisp } from '@/threatIntel/misp';
import {
  ensureIndicatorTable,
  ensureIngestCursorTable,
  indicatorClient,
  ingestCursorScope,
  readIngestCursor,
  writeIndicators,
  writeIngestCursor,
} from '@/threatIntel/storage';
import logger from '@/utils/logger';

export default class IngestThreatIntelTask
  implements HdxTask<IngestThreatIntelTaskArgs>
{
  constructor(private args: IngestThreatIntelTaskArgs) {}

  name() {
    return this.args.taskName;
  }

  async execute() {
    if (!THREAT_INTEL.url) {
      logger.info('MISP URL is unset; skipping threat intelligence ingestion');
      return;
    }
    const client = indicatorClient();
    try {
      await ensureIndicatorTable(client);
      // Each run is bounded, so it continues where the previous one stopped.
      // A cursor that can't be read or saved costs coverage, not correctness:
      // the run falls back to page 1 as before.
      const scope = ingestCursorScope(THREAT_INTEL);
      let startPage = 1;
      try {
        await ensureIngestCursorTable(client);
        startPage = await readIngestCursor(client, scope);
      } catch (error) {
        logger.warn(
          { err: serializeError(error) },
          'Threat intelligence page cursor unavailable; starting at page 1',
        );
      }
      const progress: IngestProgress = { nextPage: startPage, wrapped: false };
      // Tracking who lists what only decides early expiry. If it fails, the
      // import goes on and this pass delists nothing.
      let tracker: ListingTracker | undefined;
      const track = async (step: (t: ListingTracker) => Promise<unknown>) => {
        if (!tracker) return;
        try {
          await step(tracker);
        } catch (error) {
          tracker.abandon();
          logger.warn(
            { err: serializeError(error) },
            'Threat feed listings could not be updated; this pass is abandoned',
          );
        }
      };
      if (THREAT_INTEL.snapshotEvents.length)
        try {
          tracker = await ListingTracker.open(
            client,
            {
              scope,
              source: THREAT_INTEL.source,
              retentionDays: THREAT_INTEL.retentionDays,
              snapshotEvents: THREAT_INTEL.snapshotEvents,
            },
            startPage,
          );
        } catch (error) {
          logger.warn(
            { err: serializeError(error) },
            'Threat feed listings are unavailable; nothing is delisted by this import',
          );
        }
      let succeeded = false;
      try {
        const stats = await ingestMisp(
          THREAT_INTEL,
          async rows => {
            await writeIndicators(client, rows);
            await track(t => t.record(rows));
          },
          {
            startPage,
            progress,
            now: tracker?.now,
            onStart: () => track(t => t.start()),
            onEnd: () =>
              track(async t => {
                const outcome = await t.complete();
                logger.info(outcome, 'Threat feed pass finished');
              }),
          },
        );
        await track(t => t.restoreOutranked());
        succeeded = true;
        logger.info(
          { ...stats, startPage, ...progress },
          'Threat intelligence ingestion completed',
        );
      } finally {
        await track(t =>
          t.finish(succeeded ? 'finished' : 'failed', progress.nextPage),
        );
        // Saved after a failure too, so the next run retries the failed page
        // rather than starting over.
        try {
          await writeIngestCursor(client, scope, progress.nextPage);
        } catch (error) {
          logger.warn(
            { err: serializeError(error) },
            'Threat intelligence page cursor could not be saved',
          );
        }
      }
    } finally {
      await client.close();
    }
  }

  async asyncDispose() {}
}
