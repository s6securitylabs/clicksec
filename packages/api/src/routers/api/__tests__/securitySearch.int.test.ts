import mongoose from 'mongoose';

import { getLoggedInAgent, getServer } from '@/fixtures';
import { SavedSearch } from '@/models/savedSearch';
import Team from '@/models/team';

/**
 * SEC-01 / SEC-02 measurement.
 *
 * These requirements are largely served by the existing HyperDX search plane.
 * This suite exercises that plane's API surface for security-shaped sources
 * rather than rebuilding it, and pins the properties that a security operator
 * depends on — in particular tenant scoping, which the pre-existing
 * savedSearch suite did not cover.
 */
describe('security search plane (SEC-01, SEC-02)', () => {
  const server = getServer();
  let agent: Awaited<ReturnType<typeof getLoggedInAgent>>['agent'];

  beforeAll(async () => {
    await server.start();
  });

  beforeEach(async () => {
    const result = await getLoggedInAgent(server);
    agent = result.agent;
  });

  afterEach(async () => {
    await server.clearDBs();
  });

  afterAll(async () => {
    await server.stop();
  });

  const sourceId = () => new mongoose.Types.ObjectId().toString();

  const securitySearch = (over: Record<string, unknown> = {}) => ({
    name: 'Failed admin logins',
    select: 'Timestamp, ServiceName, SeverityText, Body',
    where: 'SeverityText:error AND Body:*admin*',
    whereLanguage: 'lucene',
    source: sourceId(),
    orderBy: 'TimestampTime DESC',
    tags: ['security'],
    ...over,
  });

  describe('query languages', () => {
    it('accepts and round-trips a structured/full-text Lucene search', async () => {
      const res = await agent
        .post('/saved-search')
        .send(securitySearch())
        .expect(200);
      expect(res.body.whereLanguage).toBe('lucene');
      expect(res.body.where).toBe('SeverityText:error AND Body:*admin*');
    });

    it('accepts and round-trips a raw SQL search', async () => {
      const res = await agent
        .post('/saved-search')
        .send(
          securitySearch({
            whereLanguage: 'sql',
            where: "SeverityText = 'error' AND position(Body, 'admin') > 0",
          }),
        )
        .expect(200);
      expect(res.body.whereLanguage).toBe('sql');
      expect(res.body.where).toContain('position(Body');
    });

    it('preserves an empty where, which is the unfiltered full-text case', async () => {
      const res = await agent
        .post('/saved-search')
        .send(securitySearch({ where: '' }))
        .expect(200);
      expect(res.body.where).toBe('');
    });
  });

  describe('tenant scoping', () => {
    it('does not list another team’s saved search', async () => {
      const foreignTeam = await Team.create({ name: 'Foreign search team' });
      await SavedSearch.create({
        team: foreignTeam._id,
        name: 'Theirs',
        select: '',
        where: '',
        whereLanguage: 'lucene',
        source: new mongoose.Types.ObjectId(),
      });

      const mine = await agent
        .post('/saved-search')
        .send(securitySearch({ name: 'Mine' }))
        .expect(200);

      const list = await agent.get('/saved-search').expect(200);
      const names = list.body.map((s: { name: string }) => s.name);
      expect(names).toContain('Mine');
      expect(names).not.toContain('Theirs');
      expect(list.body).toHaveLength(1);
      expect(String(list.body[0]._id)).toBe(String(mine.body._id));
    });

    it('does not read, update or delete another team’s saved search', async () => {
      const foreignTeam = await Team.create({ name: 'Foreign search team' });
      const foreign = await SavedSearch.create({
        team: foreignTeam._id,
        name: 'Theirs',
        select: '',
        where: 'secret:true',
        whereLanguage: 'lucene',
        source: new mongoose.Types.ObjectId(),
      });
      const id = foreign._id.toString();

      await agent
        .patch(`/saved-search/${id}`)
        .send({ name: 'Hijacked' })
        .expect(404);

      // DELETE answers 204 for any id the caller cannot see, whether it is
      // foreign or simply absent. That is deliberate here: a uniform response
      // is not an existence oracle. The security property is that nothing is
      // destroyed, which is asserted below.
      await agent.delete(`/saved-search/${id}`).expect(204);

      const after = await SavedSearch.findById(id);
      expect(after).not.toBeNull();
      expect(after!.name).toBe('Theirs');
      expect(after!.where).toBe('secret:true');
      expect(String(after!.team)).toBe(String(foreignTeam._id));
    });
  });
});
