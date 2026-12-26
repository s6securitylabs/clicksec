import { getLoggedInAgent, getServer } from '@/fixtures';

describe('external api v2', () => {
  const server = getServer();

  beforeAll(async () => {
    await server.start();
  });

  afterEach(async () => {
    await server.clearDBs();
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('GET /api/v2', async () => {
    const { agent, user } = await getLoggedInAgent(server);
    const resp = await agent
      .get(`/api/v2`)
      .set('Authorization', `Bearer ${user?.accessKey}`)
      .expect(200);
    expect(resp.body.version).toEqual('v2');
    // An explicit summary, not the stored user record: no access key, hashes
    // or other credential fields.
    expect(resp.body.user).toEqual({
      id: user?._id.toString(),
      teamId: user?.team.toString(),
      email: user?.email,
      name: user?.name,
      role: 'owner',
    });
  });
});
