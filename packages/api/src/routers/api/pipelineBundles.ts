import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import {
  decodeBundleUpload,
  previewPipelineBundleImport,
  serializeImportReceipt,
} from '@/controllers/pipelineBundleImportHttp';
import { importPipelineBundle } from '@/controllers/pipelineBundleImports';
import { exportPipelineBundle } from '@/controllers/pipelineBundles';
import { registerDeploymentTrust } from '@/controllers/pipelineBundleTrust';
import { getPublicPromotionIdentity } from '@/controllers/pipelinePromotionIdentity';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { DEPLOYMENT_TRUST_STATES } from '@/models/deploymentTrust';
import {
  BundleExportRequestSchema,
  MAX_BUNDLE_BYTES,
} from '@/pipelines/bundleSchema';
import { parsePreviewRequest } from '@/pipelines/preview';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

import { sendDrainRequiredConflict } from './pipelineMutationHttp';

const PIPELINE_BUNDLE_CONTENT_TYPE =
  'application/vnd.clicksec.pipeline-bundle+json; version=1';

const router = express.Router({ mergeParams: true });
const ParamsSchema = z
  .object({
    id: z.string(),
    version: z.string().regex(/^[1-9][0-9]{0,15}$/),
  })
  .strict();
const EmptyQuerySchema = z.object({}).strict();
const DigestSchema = z.string().regex(/^sha256:[A-Za-z0-9_-]{43}$/);
const TrustSchema = z
  .object({
    sourceDeploymentId: z.string().uuid(),
    signerKeyId: z.string().uuid(),
    signerFingerprint: DigestSchema,
    signerPublicKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .max(256),
    state: z.enum(DEPLOYMENT_TRUST_STATES),
  })
  .strict();
const ImportSchema = z
  .object({
    bundle: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .max(Math.ceil((MAX_BUNDLE_BYTES * 4) / 3) + 4),
    expectedVersion: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER - 1),
    preview: z.unknown(),
  })
  .strict()
  .superRefine((input, context) => {
    try {
      parsePreviewRequest(input.preview);
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['preview'],
        message: 'Invalid preview request',
      });
    }
  });
const exportOutcomes = getCounter('hyperdx.pipeline_bundles.exports', {
  description: 'Count of pipeline bundle export outcomes.',
});
const importOutcomes = getCounter('hyperdx.pipeline_bundles.imports', {
  description: 'Count of pipeline bundle import outcomes.',
});

const requestContext = (req: express.Request) => {
  const { teamId, userId, email } = getNonNullUserWithTeam(req);
  const team = teamId.toString();
  const actor = { userId: userId.toString(), email };
  setBusinessContext({ teamId: team, userId: actor.userId, email });
  return { team, actor };
};

router.get(
  '/identity',
  validateRequest({ query: EmptyQuerySchema }),
  async (req, res, next) => {
    try {
      requestContext(req);
      res.setHeader('Cache-Control', 'no-store');
      return res.json(
        await withSpan('pipelines.read_promotion_identity', async span => {
          const identity = await getPublicPromotionIdentity();
          span.setAttributes({
            'clicksec.deployment.id': identity.deploymentId,
            'clicksec.promotion.recipient_key_id': identity.recipient.keyId,
            'clicksec.promotion.signer_key_id': identity.signer.keyId,
          });
          return identity;
        }),
      );
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/trust',
  validateRequest({ query: EmptyQuerySchema, body: TrustSchema }),
  async (req, res, next) => {
    try {
      const { team, actor } = requestContext(req);
      const trust = await registerDeploymentTrust(team, actor, req.body);
      return res.status(201).json({
        id: trust._id.toString(),
        sourceDeploymentId: trust.sourceDeploymentId,
        signerKeyId: trust.signerKeyId,
        signerFingerprint: trust.signerFingerprint,
        state: trust.state,
      });
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/imports/preview',
  validateRequest({ query: EmptyQuerySchema, body: ImportSchema }),
  async (req, res, next) => {
    let raw: Buffer | undefined;
    try {
      const decoded = decodeBundleUpload(req.body.bundle);
      raw = decoded;
      const { team, actor } = requestContext(req);
      return res.json(
        await previewPipelineBundleImport({
          team,
          actor,
          raw: decoded,
          expectedVersion: req.body.expectedVersion,
          preview: req.body.preview,
        }),
      );
    } catch (error) {
      next(error);
    } finally {
      raw?.fill(0);
    }
  },
);

router.post(
  '/imports',
  validateRequest({ query: EmptyQuerySchema, body: ImportSchema }),
  async (req, res, next) => {
    let raw: Buffer | undefined;
    try {
      const decoded = decodeBundleUpload(req.body.bundle);
      raw = decoded;
      const { team, actor } = requestContext(req);
      const imported = await withSpan('pipelines.import_bundle', span => {
        span.setAttribute(
          'hyperdx.pipeline_bundle.expected_version',
          req.body.expectedVersion,
        );
        return importPipelineBundle({
          team,
          actor,
          raw: decoded,
          expectedVersion: req.body.expectedVersion,
          preview: req.body.preview,
        });
      });
      importOutcomes.add(1, {
        outcome: imported.repeated ? 'idempotent' : 'success',
      });
      return res
        .status(imported.repeated ? 200 : 201)
        .json(serializeImportReceipt(imported.receipt));
    } catch (error) {
      importOutcomes.add(1, { outcome: 'failure' });
      if (sendDrainRequiredConflict(error, res)) return;
      next(error);
    } finally {
      raw?.fill(0);
    }
  },
);

router.post(
  '/',
  validateRequest({
    params: ParamsSchema,
    query: EmptyQuerySchema,
    body: BundleExportRequestSchema,
  }),
  async (req, res, next) => {
    const { team, actor } = requestContext(req);
    try {
      const exported = await withSpan('pipelines.export_bundle', span => {
        span.setAttributes({
          'hyperdx.pipeline.id': req.params.id,
          'hyperdx.pipeline.version': Number(req.params.version),
        });
        return exportPipelineBundle({
          teamId: team,
          pipelineId: req.params.id,
          pipelineVersion: Number(req.params.version),
          actor,
          request: req.body,
        });
      });
      exportOutcomes.add(1, { outcome: 'success' });
      res.status(200);
      res.setHeader('Content-Type', PIPELINE_BUNDLE_CONTENT_TYPE);
      res.setHeader('Content-Length', exported.bytes.byteLength);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.filename}"`,
      );
      res.setHeader('Cache-Control', 'no-store');
      await pipeline(Readable.from([exported.bytes]), res);
    } catch (error) {
      exportOutcomes.add(1, { outcome: 'failure' });
      next(error);
    }
  },
);

export default router;
