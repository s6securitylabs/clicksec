import assert from 'node:assert/strict';

export async function verifyReaderIsolation(
  client,
  ownedDatabase,
  foreignDatabase,
) {
  await (
    await client.query({
      query: `SELECT count() FROM ${ownedDatabase}.otel_logs`,
      format: 'JSONEachRow',
    })
  ).json();
  await assert.rejects(
    client.query({
      query: `SELECT count() FROM ${foreignDatabase}.otel_logs`,
      format: 'JSONEachRow',
    }),
    /Not enough privileges|ACCESS_DENIED/,
  );
}

export async function createProductSearch({ apiUrl, first, User, cookie }) {
  const user = await User.findOne({ team: first.teamId }).lean();
  assert.ok(user?.accessKey, 'Normal registration must publish product access');
  assert.equal(user.role, 'owner');
  const profile = await fetch(`${apiUrl}/me`, { headers: { cookie } });
  assert.equal(profile.status, 200);
  assert.equal((await profile.json()).role, 'owner');
  return async (signal, generation) => {
    const expression = signal === 'logs' ? 'LogAttributes' : 'SpanAttributes';
    const response = await fetch(`${apiUrl}/api/v2/search`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${user.accessKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sourceId: first.sourceIds[signal],
        startTime: new Date(Date.now() - 60_000).toISOString(),
        endTime: new Date(Date.now() + 60_000).toISOString(),
        where: `${expression}['generation']='${generation}'`,
        whereLanguage: 'sql',
        select: `${signal === 'logs' ? 'Body' : 'SpanName'}, ${expression}['clicksec.event_id'] AS event_id, ${expression}['clicksec.event_id_version'] AS identity_version`,
      }),
    });
    const body = await response.json();
    assert.equal(
      response.status,
      200,
      `Authenticated ${signal} product search failed: ${JSON.stringify(body)}`,
    );
    assert.equal(
      body.rows,
      1,
      'Exact product query must admit the baseline transport identity',
    );
    assert.equal(
      body.data[0][signal === 'logs' ? 'Body' : 'SpanName'],
      `generation-${generation}`,
    );
    assert.match(body.data[0].event_id, /^[a-f0-9]{64}$/);
    assert.equal(body.data[0].identity_version, 'clicksec.transport-id.v0');
  };
}

export async function verifyManagedAudit(PrivilegedAudit, tenant) {
  const record = await PrivilegedAudit.findOne({
    correlationId: tenant.active.audit.correlationId,
  }).lean();
  assert.equal(record?.teamId, tenant.teamId);
  assert.equal(record.actorId, 'system:managed-provisioner');
  assert.equal(record.role, 'system');
  assert.equal(record.permission, 'credentials:manage');
  assert.equal(record.resourceType, 'managed_credentials');
  assert.equal(record.resourceId, tenant.teamId);
  assert.equal(record.fromVersion, tenant.active.generation - 1);
  assert.equal(record.toVersion, tenant.active.generation);
  assert.equal(record.outcome, 'allowed');
  assert.equal(tenant.active.audit.completed, true);
  assert.equal(
    await PrivilegedAudit.countDocuments({
      correlationId: record.correlationId,
    }),
    1,
  );
}
