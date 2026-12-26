import { createHash } from 'node:crypto';

import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { getPipeline } from '@/controllers/pipelines';
import { assertStorageAction } from '@/governance/storagePolicy';
import {
  getOwnedArchiveManifest,
  readOwnedArchiveManifest,
} from '@/lake/archiveEvidenceReader';
import { ArchiveExportRequestSchema } from '@/lake/archiveExportContract';
import { archiveExportEnabled } from '@/lake/archiveExportRuntime';
import { parseLifecycleRequest } from '@/lifecycle/pipelineLifecycleSchema';
import {
  createLifecycleOperation,
  PipelineLifecycleStoreError,
  serializeLifecycleOperation,
} from '@/lifecycle/pipelineLifecycleStore';
import { productionReplayEnabled } from '@/lifecycle/productionReplayRuntime';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { LakeExportManifestModel } from '@/models/lakeExportManifest';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const router = express.Router({ mergeParams: true });
const params = z.object({ id: z.string().min(1) }).strict();
const manifestParams = params.extend({ manifestId: z.string().uuid() });
const intent = z
  .object({
    expectedPipelineVersion: z.number().int().positive(),
    idempotencyKey: z.string().min(8).max(128),
    reason: z.string().trim().min(1).max(512),
    deadline: z.string().datetime({ offset: true }),
  })
  .strict();
const exportRequests = getCounter('hyperdx.lake.export_requests', {
  description: 'Archive product operation requests by outcome.',
});
const context = (req: express.Request) => {
  const { teamId, userId, email, lifecycleOperator } =
    getNonNullUserWithTeam(req);
  const owner = { teamId: teamId.toString(), pipelineId: req.params.id };
  setBusinessContext({ ...owner, userId: userId.toString() });
  return {
    owner,
    actor: { userId: userId.toString(), email },
    lifecycleOperator,
  };
};
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

router.get(
  '/',
  validateRequest({ params, query: z.object({}).strict() }),
  async (req, res, next) => {
    try {
      const { owner, lifecycleOperator } = context(req);
      if ((await getPipeline(owner.teamId, owner.pipelineId)) == null)
        return res.status(404).json({ message: 'Pipeline not found' });
      const manifests = await LakeExportManifestModel.find({
        team: owner.teamId,
        pipeline: owner.pipelineId,
      })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      return res.json({
        profile: 'small',
        dependency: 'clickhouse-required',
        operatorAllowed: lifecycleOperator,
        exportAvailable: archiveExportEnabled(),
        restoreAvailable: productionReplayEnabled('small-restore'),
        manifests: manifests.map(m => ({
          manifestId: m.manifestId,
          manifestHash: m.manifestHash,
          identityVersion: m.identityVersion,
          identityHash: m.identityHash,
          rowCount: m.rowCount,
          totalBytes: m.totalBytes,
          signal: m.signal ?? 'logs',
          table: m.table ?? 'otel_logs',
          schemaHash: m.schemaHash,
          sourceRange: m.sourceRange,
          createdAt: m.createdAt,
        })),
        nextCursor: null,
      });
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/',
  validateRequest({
    params,
    body: intent.extend({ archive: ArchiveExportRequestSchema }).strict(),
  }),
  async (req, res, next) => {
    try {
      const { owner, actor, lifecycleOperator } = context(req);
      if (!lifecycleOperator)
        return res
          .status(403)
          .json({ message: 'Lifecycle operator authority is required' });
      if ((await getPipeline(owner.teamId, owner.pipelineId)) == null)
        return res.status(404).json({ message: 'Pipeline not found' });
      if (!archiveExportEnabled())
        return res.status(409).json({
          message: 'Archive export worker is not configured',
          reason: 'archive-runtime-unavailable',
        });
      await assertStorageAction({
        ...owner,
        signal: req.body.archive.signal,
        action: 'archive_publish',
        actorId: actor.userId,
      });
      const { archive, ...fields } = req.body;
      const request = parseLifecycleRequest({
        ...fields,
        kind: 'export',
        target: { kind: 'export', digest: digest(archive) },
        horizon: archive,
      });
      const result = await createLifecycleOperation({
        ...owner,
        actor,
        request,
      });
      exportRequests.add(1, {
        outcome: result.created ? 'created' : 'repeated',
        signal: archive.signal,
      });
      return res
        .status(result.created ? 201 : 200)
        .json(serializeLifecycleOperation(result.operation));
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/:manifestId/query',
  validateRequest({
    params: manifestParams,
    body: z.object({ limit: z.number().int().positive().max(1000) }).strict(),
  }),
  async (req, res, next) => {
    try {
      const { owner } = context(req);
      if ((await getPipeline(owner.teamId, owner.pipelineId)) == null)
        return res.status(404).json({ message: 'Pipeline not found' });
      const manifest = await getOwnedArchiveManifest(
        owner,
        req.params.manifestId,
      );
      if (manifest == null)
        return res.status(404).json({ message: 'Archive manifest not found' });
      try {
        const rows = await readOwnedArchiveManifest(manifest);
        return res.json({
          status: 'available',
          manifestId: manifest.manifestId,
          manifestHash: manifest.manifestHash,
          totalRows: rows.length,
          rows: rows.slice(0, req.body.limit),
        });
      } catch {
        exportRequests.add(1, { outcome: 'query-error' });
        return res.status(503).json({
          status: 'unavailable',
          message: 'Archive readback failed; retained manifest requires review',
        });
      }
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/:manifestId/restore',
  validateRequest({
    params: manifestParams,
    body: intent.extend({ destinationId: z.string().uuid() }).strict(),
  }),
  async (req, res, next) => {
    try {
      const { owner, actor, lifecycleOperator } = context(req);
      if (!lifecycleOperator)
        return res
          .status(403)
          .json({ message: 'Lifecycle operator authority is required' });
      const pipeline = await getPipeline(owner.teamId, owner.pipelineId);
      if (pipeline == null)
        return res.status(404).json({ message: 'Pipeline not found' });
      const destination = pipeline.destinations.find(
        d =>
          d.destinationId === req.body.destinationId && d.kind === 'clickhouse',
      );
      if (destination == null)
        return res.status(400).json({
          message: 'Restore requires an owned ClickHouse destination',
        });
      const manifest = await getOwnedArchiveManifest(
        owner,
        req.params.manifestId,
      );
      if (manifest == null)
        return res.status(404).json({ message: 'Archive manifest not found' });
      if (manifest.signal == null || manifest.table == null)
        return res.status(409).json({
          message:
            'This historical manifest has no admitted native signal schema',
        });
      if (
        destination.enabled === false ||
        !(destination.signals ?? ['logs', 'traces', 'metrics']).includes(
          manifest.signal,
        )
      )
        return res.status(409).json({
          message:
            'This ClickHouse destination does not admit the archived signal',
        });
      if (!productionReplayEnabled('small-restore'))
        return res
          .status(409)
          .json({ message: 'Small restore runtime is not configured' });
      await assertStorageAction({
        ...owner,
        signal: manifest.signal,
        action: 'restore',
        actorId: actor.userId,
      });
      const { destinationId, ...fields } = req.body;
      const horizon = {
        profile: 'small-restore',
        owner: { ...owner, fenceEpoch: fields.expectedPipelineVersion },
        identity: {
          version: manifest.identityVersion,
          hash: manifest.identityHash,
          count: manifest.rowCount,
        },
        destination: {
          kind: 'clickhouse',
          destinationId,
          duplicatePolicy: 'exact-id-logical',
        },
        source: {
          kind: 'manifest',
          manifestId: manifest.manifestId,
          manifestHash: manifest.manifestHash,
          signal: manifest.signal,
          table: manifest.table,
        },
      };
      const request = parseLifecycleRequest({
        ...fields,
        kind: 'restore',
        target: { kind: 'restore', digest: digest(horizon) },
        horizon,
      });
      const result = await createLifecycleOperation({
        ...owner,
        actor,
        request,
      });
      exportRequests.add(1, { outcome: 'restore', signal: manifest.signal });
      return res
        .status(result.created ? 201 : 200)
        .json(serializeLifecycleOperation(result.operation));
    } catch (error) {
      next(error);
    }
  },
);
router.use(
  (
    error: unknown,
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (error instanceof PipelineLifecycleStoreError)
      return res
        .status(error.status)
        .json({ message: error.message, reason: error.reason });
    next(error);
  },
);
export default router;
