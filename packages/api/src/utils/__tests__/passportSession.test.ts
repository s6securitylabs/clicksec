import express, { NextFunction, Request, Response } from 'express';
import session from 'express-session';
import request from 'supertest';

import { findUserById } from '@/controllers/user';
import User from '@/models/user';
import { toUser } from '@/storage/teams/records';
import passport from '@/utils/passport';

jest.mock('@/controllers/user', () => ({ findUserById: jest.fn() }));

const id = '507f1f77bcf86cd799439011';
function sessionApp() {
  const app = express();
  app.use(
    session({
      secret: 'revoked-session-fixture',
      resave: false,
      saveUninitialized: false,
    }),
  );
  app.get('/seed', (req, res) => {
    req.session.passport = { user: id };
    res.sendStatus(204);
  });
  app.use(passport.initialize(), passport.session());
  app.get('/protected', (req, res) =>
    res.sendStatus(req.isAuthenticated() ? 200 : 401),
  );
  app.use(
    (_error: unknown, _req: Request, res: Response, _next: NextFunction) =>
      res.sendStatus(500),
  );
  return request.agent(app);
}

it('invalidates a removed member session and stays unauthenticated on later requests', async () => {
  jest.mocked(findUserById).mockResolvedValue(null);
  const agent = sessionApp();
  await agent.get('/seed').expect(204);
  await agent.get('/protected').expect(401);
  await agent.get('/protected').expect(401);
  expect(findUserById).toHaveBeenCalledWith(id);
});

it('keeps a database lookup error distinct from revoked membership', async () => {
  jest.mocked(findUserById).mockRejectedValue(new Error('lookup unavailable'));
  const agent = sessionApp();
  await agent.get('/seed').expect(204);
  await agent.get('/protected').expect(500);
});

it('still deserializes a current member', async () => {
  jest
    .mocked(findUserById)
    .mockResolvedValue(
      toUser(new User({ _id: id, email: 'member@example.test' })),
    );
  const agent = sessionApp();
  await agent.get('/seed').expect(204);
  await agent.get('/protected').expect(200);
});
