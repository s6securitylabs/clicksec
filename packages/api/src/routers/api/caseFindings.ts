import express from 'express';
import { z } from 'zod';
import { processRequest } from 'zod-express-middleware';

import { caseReferenceLimit } from '@/controllers/caseEvidencePins';
import { attachHistoricalFinding } from '@/controllers/caseHistoricalFinding';
import Alert from '@/models/alert';
import Case from '@/models/case';
import { teamIdOf } from '@/storage/core';
import { getDashboard, getSavedSearch } from '@/storage/dashboards';
import { getSource } from '@/storage/sources';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';
import { objectIdSchema } from '@/utils/zod';

const router = express.Router({ mergeParams: true });
const outcomes = getCounter('hyperdx.case.finding_attachments', {
  description: 'Finding query attachment outcomes.',
});
const body = z
  .object({
    alertId: objectIdSchema,
    from: z.number().int().nonnegative(),
    to: z.number().int().nonnegative(),
  })
  .strict()
  .refine(
    window =>
      window.to > window.from &&
      window.to - window.from <= 31 * 24 * 60 * 60 * 1000,
    'Finding window must be at most 31 days',
  );

router.post(
  '/',
  processRequest({
    params: z.object({ id: objectIdSchema }),
    body: z.union([
      body,
      z.object({ alertHistoryId: objectIdSchema }).strict(),
    ]),
  }),
  async (req, res, next) => {
    try {
      const team = req.user?.team?.toString();
      if (!team) return res.sendStatus(403);
      setBusinessContext({ teamId: team, userId: req.user?._id.toString() });
      if (!(await Case.exists({ _id: req.params.id, team })))
        return res.sendStatus(404);
      if ('alertHistoryId' in req.body) {
        const data = await attachHistoricalFinding(
          team,
          req.params.id,
          req.body.alertHistoryId,
          req.user!._id.toString(),
        );
        outcomes.add(1, { outcome: 'historical_stored' });
        return res.json({ data });
      }
      const findingInput = req.body;
      const alert = await Alert.findOne({ _id: req.body.alertId, team }).lean();
      if (!alert) return res.sendStatus(404);
      const saved = alert.savedSearch
        ? await getSavedSearch(teamIdOf(team), alert.savedSearch.toString())
        : null;
      const dashboard = alert.dashboard
        ? await getDashboard(teamIdOf(team), alert.dashboard.toString())
        : null;
      const tile = dashboard?.tiles.find(tile => tile.id === alert.tileId);
      const config = saved ?? tile?.config;
      const sourceId =
        config == null ? undefined : Reflect.get(config, 'source');
      if (
        !sourceId ||
        !z
          .string()
          .regex(/^[a-f0-9]{24}$/)
          .safeParse(sourceId.toString()).success
      ) {
        outcomes.add(1, { outcome: 'query_unavailable' });
        return res.status(409).json({
          message: 'This finding has no source-scoped related-event query',
        });
      }
      const source = await getSource(teamIdOf(team), sourceId.toString());
      if (!source) return res.sendStatus(404);
      const where = Reflect.get(config!, 'where');
      const language = Reflect.get(config!, 'whereLanguage');
      const select = Reflect.get(config!, 'select');
      const filters = Reflect.get(config!, 'filters');
      const finding = {
        alertId: alert._id,
        sourceId: source._id,
        name: alert.name || saved?.name || 'Detection finding',
        version: alert.version ?? 1,
        sourceSnapshot: {
          connectionId: source.connection.toString(),
          ...source.from,
          kind: source.kind,
        },
        searchContext: {
          from: req.body.from,
          to: req.body.to,
          where: typeof where === 'string' ? where : '',
          whereLanguage: language === 'lucene' ? 'lucene' : 'sql',
          ...(typeof select === 'string' && { select }),
          ...(Array.isArray(filters) && { filters: JSON.stringify(filters) }),
        },
        addedAt: new Date(),
        addedBy: req.user?._id,
      };
      const updated = await Case.findOneAndUpdate(
        {
          _id: req.params.id,
          team,
          ...caseReferenceLimit,
          findings: {
            $not: {
              $elemMatch: {
                alertId: alert._id,
                'searchContext.from': req.body.from,
                'searchContext.to': req.body.to,
              },
            },
          },
        },
        { $push: { findings: finding } },
        { new: true, runValidators: true },
      );
      const existing =
        updated ?? (await Case.findOne({ _id: req.params.id, team }));
      if (!existing) return res.sendStatus(404);
      if (
        !updated &&
        !existing.findings?.some(
          f =>
            f.alertId.toString() === findingInput.alertId &&
            f.searchContext.from === findingInput.from &&
            f.searchContext.to === findingInput.to,
        )
      )
        return res.status(409).json({
          message:
            'A case can contain at most 500 evidence and finding references',
        });
      outcomes.add(1, { outcome: updated ? 'stored' : 'already_present' });
      return res.json({ data: existing });
    } catch (error) {
      outcomes.add(1, { outcome: 'failed' });
      next(error);
    }
  },
);

export default router;
