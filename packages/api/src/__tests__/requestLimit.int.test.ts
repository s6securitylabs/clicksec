import http from 'node:http';
import type { AddressInfo } from 'node:net';

import mongoose from 'mongoose';

import { getAgent, getLoggedInAgent, getServer } from '@/fixtures';

jest.mock('@/config', () => ({
  ...jest.requireActual('@/config'),
  MAX_REQUESTS: 4,
  MAX_UNKNOWN_REQUESTS: 2,
}));

describe('limits on requests in the real app', () => {
  const server = getServer();
  let waiting: http.ClientRequest[] = [];

  beforeAll(() => server.start());
  afterEach(async () => {
    waiting.forEach(req => req.destroy());
    waiting = [];
    await pause();
    await server.clearDBs();
  });
  afterAll(() => server.stop());

  const pause = () => new Promise(resolve => setTimeout(resolve, 200));

  /**
   * Requests whose body never arrives. Returns the status each one got so far,
   * in the order they were sent; undefined while it is still being read.
   */
  async function hold(count: number, path: string, headers = {}, size = 100) {
    const { port } = server.getHttpServer().address() as AddressInfo;
    const answers: (number | undefined)[] = Array(count).fill(undefined);
    for (let i = 0; i < count; i++) {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'content-length': size,
          ...headers,
        },
      });
      req.on('error', () => undefined);
      req.on('response', res => {
        answers[i] = res.statusCode;
        res.resume();
      });
      req.flushHeaders();
      waiting.push(req);
    }
    await pause();
    return answers;
  }

  it('lets a new caller in when others do not finish sending, and serves signed-in users', async () => {
    const { agent } = await getLoggedInAgent(server);
    const answers = await hold(2, '/no-such-address');
    expect(answers).toEqual([undefined, undefined]);
    await getAgent(server).get('/health').expect(200);
    await agent.get('/me').expect(200);
    // Neither of those needed one of the two places.
    expect(answers).toEqual([undefined, undefined]);

    await getAgent(server).get('/no-such-address').expect(404);
    await pause();
    // Only one had to leave. Either can be the oldest: they came together.
    expect(answers.filter(status => status === 408)).toHaveLength(1);
    expect(answers.filter(status => status === undefined)).toHaveLength(1);

    await hold(1, '/no-such-address');
    await getAgent(server)
      .get('/api/v2')
      .set('Authorization', 'Bearer wrong')
      .expect(401);
    await pause();
    expect(answers).toEqual([408, 408]);
    await agent.get('/me').expect(200);
  });

  it('stops counting a caller as unknown once the key is found', async () => {
    const { user } = await getLoggedInAgent(server);
    const key = { Authorization: `Bearer ${user.accessKey}` };
    const answers = await hold(2, '/api/v2/dashboards', key, 5_000);
    await getAgent(server).get('/no-such-address').expect(404);
    await getAgent(server).get('/api/v2').set(key).expect(200);
    await pause();
    // They no longer hold one of the two places, so nobody had to leave.
    expect(answers).toEqual([undefined, undefined]);
  });

  it('refuses everyone but health checks when the total is reached', async () => {
    const { agent, user } = await getLoggedInAgent(server);
    const key = { Authorization: `Bearer ${user.accessKey}` };
    // Two at a time: until its key is checked, each needs one of the two places
    // for unknown callers.
    const first = await hold(2, '/api/v2/dashboards', key, 5_000);
    const second = await hold(2, '/api/v2/dashboards', key, 5_000);
    const refused = await agent.get('/me').expect(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.body.message).toMatch(/busy/);
    await getAgent(server).get('/no-such-address').expect(503);
    await getAgent(server).get('/health').expect(200);
    expect([...first, ...second]).toEqual(Array(4).fill(undefined));

    waiting.forEach(req => req.destroy());
    await pause();
    // The session is still good.
    await agent.get('/me').expect(200);
  });

  it('looks up no session for a cookie with a wrong signature, and one for a failed sign-in', async () => {
    const get = jest.spyOn(
      jest.requireActual('connect-mongo').prototype,
      'get',
    );
    await getAgent(server)
      .get('/no-such-address')
      .set('Cookie', `connect.sid=s%3A${'A'.repeat(32)}.${'B'.repeat(43)}`)
      .expect(404);
    expect(get).not.toHaveBeenCalled();

    const failed = await getAgent(server)
      .post('/login/password')
      .send({ email: 'nobody@example.com', password: 'Wrong-Password-1!' })
      .expect(303);
    const cookie = failed.headers['set-cookie'];
    expect(cookie).toBeDefined();
    expect(
      await mongoose.connection.collection('sessions').countDocuments(),
    ).toBe(1);
    await getAgent(server).get('/me').set('Cookie', cookie).expect(401);
    expect(get).toHaveBeenCalledTimes(1);
    get.mockRestore();
  });
});
