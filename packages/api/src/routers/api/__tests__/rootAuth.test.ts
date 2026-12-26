import express from 'express';
import request from 'supertest';

import * as config from '@/config';
import rootRouter from '@/routers/api/root';

jest.mock('@/controllers/team', () => ({
  createTeam: jest.fn(),
  isTeamExisting: jest.fn().mockResolvedValue(true),
}));

describe('root authentication discovery', () => {
  const app = express().use(rootRouter);

  it('advertises the disabled OIDC provider without exposing configuration', async () => {
    const response = await request(app).get('/installation').expect(200);

    expect(response.body).toEqual({
      isTeamExisting: true,
      oidc: { enabled: false, providerName: 'Keycloak' },
      cases: config.CASE_MODE,
    });
    expect(JSON.stringify(response.body)).not.toContain('client');
    expect(JSON.stringify(response.body)).not.toContain('issuer');
  });

  it('does not expose an OIDC login endpoint unless configured', async () => {
    await request(app).get('/login/oidc').expect(404);
  });
});
