import express from 'express';
import request from 'supertest';

import { getPipeline } from '@/controllers/pipelines';
import { createLifecycleOperation } from '@/lifecycle/pipelineLifecycleStore';
import router from '@/routers/api/pipelineLifecycleOperations';

jest.retryTimes(0);
jest.mock('@/controllers/pipelines', () => ({ getPipeline: jest.fn() }));
jest.mock('@/middleware/auth', () => ({
  getNonNullUserWithTeam: () => ({
    teamId: '64b000000000000000000001',
    userId: '64b000000000000000000002',
    email: 'operator@example.test',
    lifecycleOperator: true,
  }),
}));
jest.mock('@/lake/archiveReplayPin', () => ({ pinArchiveReplay: jest.fn() }));
jest.mock('@/lifecycle/pipelineLifecycleQueries', () => ({
  listLifecycleOperations: jest.fn(),
  requestLifecycleCancellation: jest.fn(),
}));
jest.mock('@/lifecycle/pipelineLostMemberService', () => ({
  requestLostPipelineMemberReturn: jest.fn(),
}));
jest.mock('@/lifecycle/pipelineLifecycleStore', () => ({
  ...jest.requireActual('@/lifecycle/pipelineLifecycleStore'),
  createLifecycleOperation: jest.fn(),
}));

const app = express();
app.use(express.json());
app.use('/pipelines/:id/lifecycle', router);
app.use(
  (
    error: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    res.status(500).json({ message: 'Unexpected operation creation' });
  },
);
const pipelineId = '64b000000000000000000003';
const nativeRequest = () => ({
  kind: 'export',
  expectedPipelineVersion: 7,
  idempotencyKey: 'native-export-request-0001',
  reason: 'Export selected native log originals',
  deadline: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  target: { kind: 'export', digest: 'a'.repeat(64) },
  horizon: {
    profile: 'native-snapshot',
    destinationId: '60000000-0000-4000-8000-000000000001',
    table: 'logs_otlp_v1',
    resourceProfile: 'bounded-v1',
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getPipeline).mockResolvedValue({
    schemaVersion: 1,
    version: 7,
    name: 'Owned Pipeline availability stub',
    enabled: true,
    target: { role: 'gateway' },
    sources: [],
    processors: [],
    routes: [],
    destinations: [],
    id: pipelineId,
    createdAt: '2026-10-07T00:00:00.000Z',
    updatedAt: '2026-10-07T00:00:00.000Z',
  });
  jest
    .mocked(createLifecycleOperation)
    .mockRejectedValue(new Error('Creation must not run'));
});

it('refuses a new native-snapshot export, which older releases accepted', async () => {
  const response = await request(app)
    .post(`/pipelines/${pipelineId}/lifecycle`)
    .send(nativeRequest());
  expect(response.status).toBe(400);
  expect(createLifecycleOperation).not.toHaveBeenCalled();
});
