import agentsRouter from './agents';
import aiRouter from './ai';
import alertsRouter from './alerts';
import casesRouter from './cases';
import dashboardRouter from './dashboards';
import detectionsRouter from './detections';
import emailChannelsRouter from './emailChannels';
import fleetConfigRouter from './fleetConfig';
import meRouter from './me';
import pipelinesRouter from './pipelines';
import prometheusRouter from './prometheus';
import rootRouter from './root';
import suppressionRulesRouter from './suppressionRules';
import teamRouter from './team';
import webhooksRouter from './webhooks';

export default {
  aiRouter,
  agentsRouter,
  alertsRouter,
  casesRouter,
  detectionsRouter,
  dashboardRouter,
  emailChannelsRouter,
  fleetConfigRouter,
  meRouter,
  pipelinesRouter,
  prometheusRouter,
  rootRouter,
  suppressionRulesRouter,
  teamRouter,
  webhooksRouter,
};
