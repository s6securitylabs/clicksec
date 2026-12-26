import assert from 'node:assert/strict';

import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

import { ReadOnlyClickhouseClient } from '@/governance/readOnlyClickhouseClient';
import { validateUserAccessKey } from '@/middleware/auth';
import Connection from '@/models/connection';
import PrivilegedAudit from '@/models/privilegedAudit';
import Team from '@/models/team';
import User from '@/models/user';
import proxy from '@/routers/api/clickhouseProxy';

let stage = 'setup';
async function main() {
  const uri = process.env.CLICKSEC_GOVERNANCE_TEST_MONGO_URI;
  const endpoint = process.env.CLICKSEC_GOVERNANCE_TEST_CLICKHOUSE_URL;
  if (
    !uri ||
    !/\/clicksec_governance_20261006(?:\?|$)/.test(uri) ||
    !endpoint ||
    new URL(endpoint).hostname !== '127.0.0.1'
  )
    throw new Error('Explicit isolated governance fixtures required');
  const database = `clicksec_governance_${process.pid}`;
  await mongoose.connect(uri);
  const app = express();
  app.use(express.text({ type: '*/*' }));
  app.use('/clickhouse-proxy', validateUserAccessKey, proxy);
  const team = await Team.create({ name: 'Read boundary' });
  async function sql(query: string) {
    const response = await fetch(endpoint!, { method: 'POST', body: query });
    if (!response.ok) throw new Error('Isolated fixture query failed');
    return response.text();
  }
  try {
    await sql(`CREATE DATABASE ${database}`);
    await sql(
      `CREATE TABLE ${database}.evidence (marker String) ENGINE=MergeTree ORDER BY marker`,
    );
    await sql(`INSERT INTO ${database}.evidence VALUES ('original')`);
    const user = await User.create({
      team: team._id,
      email: `proxy-${process.pid}@example.test`,
      role: 'viewer',
    });
    const connection = await Connection.create({
      team: team._id,
      name: 'Writable fixture',
      host: endpoint,
      username: 'default',
      password: '',
    });
    function query(statement: string, parameters = '') {
      return request(app)
        .post(`/clickhouse-proxy/?${parameters}`)
        .set('Authorization', `Bearer ${user.accessKey}`)
        .set('x-hyperdx-connection-id', connection._id.toString())
        .set('Content-Type', 'text/plain')
        .send(statement);
    }
    // First demonstrate the fixture's selected credentials have write access.
    await sql(`INSERT INTO ${database}.evidence VALUES ('direct-writer')`);
    stage = 'viewer_write_refusal';
    const response = await query(
      `INSERT INTO ${database}.evidence VALUES ('bypass')`,
      'readonly=0&READONLY=0',
    );
    assert.equal(response.status, 403, 'Viewer write must be refused');
    assert.equal(
      await sql(
        `SELECT count() FROM ${database}.evidence WHERE marker='bypass'`,
      ),
      '0\n',
    );
    const attacks = [
      `ALTER TABLE ${database}.evidence DELETE WHERE 1`,
      `DROP TABLE ${database}.evidence`,
      `SELECT 1; DROP TABLE ${database}.evidence`,
      `BACKUP TABLE ${database}.evidence TO Disk('backups','governance')`,
      `RESTORE TABLE ${database}.evidence FROM Disk('backups','governance')`,
      "CREATE NAMED COLLECTION governance AS url='https://example.test'",
      "SELECT 1 INTO OUTFILE '/tmp/governance-output'",
    ];
    for (const statement of attacks) {
      stage = `privileged_refusal_${attacks.indexOf(statement)}`;
      assert.equal(
        (await query(statement)).status,
        403,
        'Privileged query must be refused',
      );
      assert.equal(
        await sql(`SELECT count() FROM ${database}.evidence`),
        '2\n',
      );
    }
    stage = 'read_mode';
    const good = await query(
      "SELECT getSetting('readonly') FORMAT JSONEachRow",
      'readonly=0&readonly=0&session_id=external',
    ).set('X-ClickHouse-Settings', 'readonly=0');
    assert.equal(good.status, 200, 'Actual read must remain usable');
    assert.equal(Object.values(JSON.parse(good.text))[0], 2);
    stage = 'sql_setting_override';
    const override = await query('SELECT 1 SETTINGS readonly=0');
    assert.ok(override.status >= 400, 'SQL cannot relax readonly mode');
    stage = 'durable_denials';
    const denials = await PrivilegedAudit.countDocuments({
      teamId: team._id.toString(),
      operation: 'query.refused',
      outcome: 'denied',
    });
    assert.equal(denials, 8, 'Every privileged query denial must be durable');
    stage = 'internal_read_client';
    const client = new ReadOnlyClickhouseClient({
      host: endpoint,
      username: 'default',
      password: '',
    });
    try {
      const result = await client.query({
        query: "SELECT getSetting('readonly') AS mode",
        format: 'JSONEachRow',
      });
      assert.equal((await result.json<{ mode: number }>())[0].mode, 2);
      for (const statement of attacks)
        await assert.rejects(() => client.query({ query: statement }));
    } finally {
      await client.close();
    }
    console.log(
      JSON.stringify({
        passed: true,
        attacks: 8,
        readOnlyMode: 2,
        durableDenials: denials,
        internalReadClient: true,
      }),
    );
  } finally {
    await sql(`DROP DATABASE IF EXISTS ${database}`);
    await Promise.all([
      Team.deleteOne({ _id: team._id }),
      User.deleteMany({ team: team._id }),
      Connection.deleteMany({ team: team._id }),
      PrivilegedAudit.deleteMany({ teamId: team._id.toString() }),
    ]);
    await mongoose.disconnect();
  }
}

void main().catch(error => {
  console.error(
    JSON.stringify({
      passed: false,
      stage,
      ...(error instanceof assert.AssertionError
        ? { actual: error.actual, expected: error.expected }
        : {}),
    }),
  );
  process.exitCode = 1;
});
