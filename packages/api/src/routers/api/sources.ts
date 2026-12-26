import { SaveSourceFieldMappingsSchema } from '@hyperdx/common-utils/dist/sourceFieldMappings';
import { SplPreviewError } from '@hyperdx/common-utils/dist/splPreview';
import {
  SourceSchema,
  SourceSchemaNoId,
} from '@hyperdx/common-utils/dist/types';
import express from 'express';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { validateConnectionId } from '@/controllers/connection';
import {
  resolveSourceFieldMappings,
  saveSourceFieldMappings,
  SourceMappingError,
} from '@/controllers/sourceFieldMappings';
import {
  createSource,
  deleteSource,
  getSources,
  toSourceReply,
  updateSource,
} from '@/controllers/sources';
import { compileCurrentSpl, inspectSpl } from '@/controllers/splExecution';
import { getNonNullUserWithTeam } from '@/middleware/auth';
import { dropEmptyObjects } from '@/utils/emptyObjects';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router();

router.get(
  '/:id/spl-preview',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
    query: z
      .object({
        query: z.string().min(1).max(8192),
        from: z.string().datetime(),
        to: z.string().datetime(),
      })
      .strict(),
  }),
  async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      const preview = await compileCurrentSpl(
        teamId.toString(),
        req.params.id,
        req.query,
      );
      res.json(inspectSpl(req, preview));
    } catch (error) {
      if (error instanceof SplPreviewError) {
        res.status(400).json({
          code: error.code,
          message: error.message,
          position: error.position,
        });
      } else if (error instanceof SourceMappingError) {
        res
          .status(error.statusCode)
          .json({ code: error.code, message: error.message });
      } else next(error);
    }
  },
);

router.get(
  '/:id/field-mappings',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
    query: z.object({ index: z.string().min(1).max(128) }).strict(),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      res.json(
        await resolveSourceFieldMappings(
          teamId.toString(),
          req.params.id,
          req.query.index,
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);

router.put(
  '/:id/field-mappings',
  validateRequest({
    params: z.object({ id: objectIdSchema }),
    body: SaveSourceFieldMappingsSchema,
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);
      res.json(
        await saveSourceFieldMappings(
          teamId.toString(),
          req.params.id,
          req.body,
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);

router.get('/', async (req, res, next) => {
  try {
    const { teamId } = getNonNullUserWithTeam(req);

    const sources = await getSources(teamId.toString());

    return res.json(sources.map(toSourceReply));
  } catch (e) {
    next(e);
  }
});

router.post(
  '/',
  validateRequest({
    body: SourceSchemaNoId,
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);

      const connectionCheck = await validateConnectionId(
        req.body.connection,
        teamId,
      );
      if (!connectionCheck.ok) {
        return res
          .status(connectionCheck.status)
          .json({ message: connectionCheck.message });
      }

      const source = await createSource(teamId.toString(), req.body);

      res.json(dropEmptyObjects(source));
    } catch (e) {
      next(e);
    }
  },
);

router.put(
  '/:id',
  validateRequest({
    body: SourceSchema,
    params: z.object({
      id: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);

      const connectionCheck = await validateConnectionId(
        req.body.connection,
        teamId,
      );
      if (!connectionCheck.ok) {
        return res
          .status(connectionCheck.status)
          .json({ message: connectionCheck.message });
      }

      const source = await updateSource(
        teamId.toString(),
        req.params.id,
        req.body,
      );

      if (!source) {
        res.status(404).send('Source not found');
        return;
      }

      return res.status(200).send();
    } catch (e) {
      next(e);
    }
  },
);

router.delete(
  '/:id',
  validateRequest({
    params: z.object({
      id: objectIdSchema,
    }),
  }),
  async (req, res, next) => {
    try {
      const { teamId } = getNonNullUserWithTeam(req);

      await deleteSource(teamId.toString(), req.params.id);

      return res.status(200).send();
    } catch (e) {
      next(e);
    }
  },
);

export default router;
