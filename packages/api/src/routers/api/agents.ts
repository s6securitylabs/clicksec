import express from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';

import { listPipelines } from '@/controllers/pipelines';
import {
  type AgentListItem,
  classifyInventoryAgent,
  projectFleetAgent,
} from '@/fleet/agentEvidence';
import { getNonNullUserWithTeam, isUserAuthenticated } from '@/middleware/auth';
import { AgentModel } from '@/models/agent';
import { unknownContinuousBacklogAge } from '@/pipelines/continuousBacklogAge';
import { MAX_DELIVERY_SNAPSHOT_PIPELINES } from '@/pipelines/deliveryMetrics';
import {
  createDeliverySampleWindow,
  readPipelineDeliveryStatuses,
  summarizeDeliveryTelemetry,
  worstContinuousBacklogAge,
} from '@/pipelines/deliveryStatusService';
import { getCounter, setBusinessContext } from '@/utils/instrumentation';

const agentQuerySchema = z
  .object({
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|100)$/)
      .optional(),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{32}$/)
      .refine(value => {
        const decoded = Buffer.from(value, 'base64url').toString('utf8');
        return (
          /^[0-9a-f]{24}$/.test(decoded) &&
          Buffer.from(decoded, 'utf8').toString('base64url') === value
        );
      })
      .optional(),
  })
  .strict();

const fleetRequestsCounter = getCounter('hyperdx.fleet.agent_requests', {
  description:
    'Count of fleet agent API requests, labeled by bounded operation and outcome.',
});

const router = express.Router();
router.use(isUserAuthenticated);

router.get(
  '/summary',
  validateRequest({ query: z.object({}).strict() }),
  async (req, res, next) => {
    try {
      const now = new Date();
      const { teamId, userId } = getNonNullUserWithTeam(req);
      setBusinessContext({
        teamId: teamId.toString(),
        userId: userId.toString(),
      });
      const drift = { 'in-sync': 0, converging: 0, drifted: 0, unknown: 0 };
      const rollout = {
        pending: 0,
        offered: 0,
        applying: 0,
        applied: 0,
        failed: 0,
        stale: 0,
      };
      const remoteConfigStatuses = {
        UNSET: 0,
        APPLIED: 0,
        APPLYING: 0,
        FAILED: 0,
        unknown: 0,
      };
      const freshness = { fresh: 0, stale: 0 };
      const roles = { edge: 0, gateway: 0 };
      const configVersions = new Map<string, number>();
      const agentVersions = new Map<string, number>();
      let totalAgents = 0;

      for await (const agent of AgentModel.find({ team: teamId }).cursor()) {
        totalAgents += 1;
        const classification = classifyInventoryAgent(agent, now);
        drift[classification.drift] += 1;
        rollout[classification.rollout] += 1;
        freshness[classification.rollout === 'stale' ? 'stale' : 'fresh'] += 1;
        roles[agent.role] += 1;
        const remoteStatus = agent.remoteConfigStatus?.status ?? 'unknown';
        switch (remoteStatus) {
          case 'UNSET':
            remoteConfigStatuses.UNSET += 1;
            break;
          case 'APPLIED':
            remoteConfigStatuses.APPLIED += 1;
            break;
          case 'APPLYING':
            remoteConfigStatuses.APPLYING += 1;
            break;
          case 'FAILED':
            remoteConfigStatuses.FAILED += 1;
            break;
          case 'unknown':
            remoteConfigStatuses.unknown += 1;
            break;
        }
        const configVersion = agent.configVersion?.toString() ?? 'unknown';
        configVersions.set(
          configVersion,
          (configVersions.get(configVersion) ?? 0) + 1,
        );
        const attributes = [
          ...(agent.agentDescription?.identifyingAttributes ?? []),
          ...(agent.agentDescription?.nonIdentifyingAttributes ?? []),
        ];
        const agentVersion =
          attributes.find(attribute => attribute.key === 'service.version')
            ?.stringValue ?? 'unknown';
        agentVersions.set(
          agentVersion,
          (agentVersions.get(agentVersion) ?? 0) + 1,
        );
      }

      const status =
        totalAgents === 0
          ? 'unknown'
          : drift['in-sync'] === totalAgents && rollout.applied === totalAgents
            ? 'healthy'
            : drift.unknown > 0 || rollout.pending > 0 || rollout.stale > 0
              ? 'unknown'
              : 'degraded';
      const pipelines = (await listPipelines(teamId.toString())).filter(
        pipeline =>
          pipeline.enabled &&
          pipeline.destinations.some(destination => destination.enabled),
      );
      const deliveryWindow = createDeliverySampleWindow(now);
      const delivery =
        pipelines.length > MAX_DELIVERY_SNAPSHOT_PIPELINES
          ? []
          : await readPipelineDeliveryStatuses(
              teamId.toString(),
              pipelines,
              now,
            );
      const continuousBacklogAge =
        pipelines.length > MAX_DELIVERY_SNAPSHOT_PIPELINES
          ? unknownContinuousBacklogAge(deliveryWindow, 'query-bounds-exceeded')
          : worstContinuousBacklogAge(delivery, deliveryWindow);
      const deliveryTelemetry = summarizeDeliveryTelemetry(delivery);
      fleetRequestsCounter.add(1, { operation: 'summary', outcome: 'success' });
      return res.json({
        status,
        asOf: now.toISOString(),
        totalAgents,
        drift,
        rollout,
        remoteConfigStatuses,
        freshness,
        configVersions: Object.fromEntries(configVersions),
        agentVersions: Object.fromEntries(agentVersions),
        topology: { status: 'configured', roles },
        continuousBacklogAge,
        deliveryTelemetry,
      });
    } catch (error) {
      fleetRequestsCounter.add(1, { operation: 'summary', outcome: 'error' });
      next(error);
    }
  },
);

router.get(
  '/',
  validateRequest({ query: agentQuerySchema }),
  async (
    req,
    res: express.Response<{
      data: AgentListItem[];
      page: { nextCursor: string | null };
    }>,
    next,
  ) => {
    try {
      const now = new Date();
      const { teamId, userId } = getNonNullUserWithTeam(req);
      setBusinessContext({
        teamId: teamId.toString(),
        userId: userId.toString(),
      });
      const parsedQuery = agentQuerySchema.parse(req.query);
      const limit = parsedQuery.limit ? Number(parsedQuery.limit) : 50;
      const cursor = parsedQuery.cursor;
      const cursorId = cursor
        ? new mongoose.Types.ObjectId(
            Buffer.from(cursor, 'base64url').toString('utf8'),
          )
        : undefined;
      const agents = await AgentModel.find({
        team: teamId,
        ...(cursorId ? { _id: { $gt: cursorId } } : {}),
      })
        .sort({ _id: 1 })
        .limit(limit + 1);
      const hasNextPage = agents.length > limit;
      const pageAgents = agents.slice(0, limit);
      const data = pageAgents.map(agent => projectFleetAgent(agent, now));
      const nextCursor = hasNextPage
        ? Buffer.from(
            pageAgents[pageAgents.length - 1]._id.toString(),
            'utf8',
          ).toString('base64url')
        : null;
      fleetRequestsCounter.add(1, { operation: 'list', outcome: 'success' });
      return res.json({ data, page: { nextCursor } });
    } catch (error) {
      fleetRequestsCounter.add(1, { operation: 'list', outcome: 'error' });
      next(error);
    }
  },
);

export default router;
