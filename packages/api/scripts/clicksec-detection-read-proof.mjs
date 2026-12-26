import assert from 'node:assert/strict';

import { ObjectId } from 'mongodb';

// Called only after the parent fixture validates disposable loopback storage.
export async function createDetectionReadProof({
  request,
  cookies,
  metadata,
  teams,
  sourceIds,
  unverifiedSourceIds,
}) {
  const savedSearchIds = [new ObjectId(), new ObjectId()];
  const unverifiedSearchIds = unverifiedSourceIds.map(() => new ObjectId());
  const crossSourceSearchId = new ObjectId();
  const search = (id, team, source) => ({
    _id: id,
    team: new ObjectId(team),
    source,
    name: 'Disposable managed detection',
    select: 'Body',
    where: '',
    whereLanguage: 'sql',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await metadata
    .collection('savedsearches')
    .insertMany([
      ...savedSearchIds.map((id, i) =>
        search(id, teams.at(i), sourceIds.at(i)),
      ),
      ...unverifiedSearchIds.map((id, i) =>
        search(id, teams.at(0), unverifiedSourceIds.at(i)),
      ),
      search(crossSourceSearchId, teams.at(0), sourceIds.at(1)),
    ]);
  const preview = (index, savedSearchId, overrides = {}) =>
    request('/alerts/preview/live', {
      method: 'POST',
      cookie: cookies.at(index),
      json: {
        savedSearchId: savedSearchId.toString(),
        detection: { threshold: 1, thresholdType: 'above', interval: '1m' },
        from: new Date(Date.now() - 120_000).toISOString(),
        to: new Date(Date.now() + 120_000).toISOString(),
        groupBy: 'Body',
        ...overrides,
      },
    });
  const own = async (index, overrides) => {
    const response = await preview(index, savedSearchIds.at(index), overrides);
    assert.equal(response.status, 200, response.body);
    const data = JSON.parse(response.body).data;
    assert.equal(data.wouldFireCount, 1, response.body);
    assert.ok(
      data.windows.some(
        window => window.group === `mcp-owner-${index}` && window.value === 1,
      ),
      response.body,
    );
    assert.ok(!response.body.includes(`mcp-owner-${1 - index}`), response.body);
  };
  const blocked = async (index, message) => {
    const response = await preview(index, savedSearchIds.at(index));
    assert.equal(response.status, 404, response.body);
    assert.ok(response.body.includes(message), response.body);
    assert.equal(
      JSON.parse(response.body).data,
      undefined,
      'Failure fabricated preview windows',
    );
  };
  return {
    own,
    blocked,
    async negatives(databases) {
      for (let i = 0; i < 2; i++) {
        await own(i);
        const cross = await preview(i, savedSearchIds.at(1 - i));
        assert.equal(cross.status, 404, cross.body);
        assert.ok(cross.body.includes('Unknown saved search'), cross.body);
      }
      const crossSource = await preview(0, crossSourceSearchId);
      assert.equal(crossSource.status, 404, crossSource.body);
      assert.ok(crossSource.body.includes('Unknown source'), crossSource.body);
      for (const id of unverifiedSearchIds) {
        const response = await preview(0, id);
        assert.equal(response.status, 404, response.body);
        assert.ok(
          response.body.includes('Source is outside the managed ClickSec read'),
          response.body,
        );
      }
      await own(0, {
        where: `1 = 1 AND (SELECT count() FROM ${databases.at(0)}.mcp_logs) > 0`,
        whereLanguage: 'sql',
      });
      const rawSql = await preview(0, savedSearchIds.at(0), {
        where: `1 = 1 AND (SELECT count() FROM ${databases.at(1)}.mcp_logs) > 0`,
        whereLanguage: 'sql',
      });
      assert.equal(rawSql.status, 404, rawSql.body);
      assert.ok(
        rawSql.body.includes('Preview query failed; no result can be reported'),
        rawSql.body,
      );
      assert.equal(JSON.parse(rawSql.body).data, undefined);
      await own(0);
    },
  };
}
