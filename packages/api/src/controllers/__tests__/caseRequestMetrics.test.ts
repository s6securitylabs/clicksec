import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { caseRequestMetrics } from '@/controllers/caseRequestMetrics';
import User from '@/models/user';
import {
  recordOperationOutcome,
  setBusinessContext,
} from '@/utils/instrumentation';

jest.mock('@/utils/instrumentation', () => ({
  recordOperationOutcome: jest.fn(),
  setBusinessContext: jest.fn(),
}));

it('measures a real authenticated HTTP request with IDs only on the business context', async () => {
  const team = new mongoose.Types.ObjectId();
  const user = new User({ team, email: 'case-metrics@example.test' });
  const app = express();
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  app.use(caseRequestMetrics);
  app.patch('/cases/:id', (_req, res) => {
    res.sendStatus(503);
  });
  await request(app).patch('/cases/private-case').expect(503);
  expect(setBusinessContext).toHaveBeenCalledWith({
    teamId: team.toString(),
    userId: user.id,
  });
  expect(recordOperationOutcome).toHaveBeenCalledWith({
    operation: 'cases.write',
    outcome: 'error',
    durationMs: expect.any(Number),
  });
});
