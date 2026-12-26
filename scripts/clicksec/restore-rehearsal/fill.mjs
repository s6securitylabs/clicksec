// Fill the rehearsal install through the same web API that the pages use.
// All names, people and addresses are made up.
import { existsSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const url = process.env.URL;
export const EMAIL = 'owner@example.com';
export const PASSWORD = 'Rehearsal-only-1!';
let cookie = '';

const call = async (method, path, body, expected = [200, 201]) => {
  const response = await fetch(url + path, {
    method,
    redirect: 'manual',
    headers: { 'content-type': 'application/json', cookie },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  assert.ok(
    expected.includes(response.status),
    `${method} ${path}: ${response.status} ${text.slice(0, 300)}`,
  );
  const [value] = response.headers.getSetCookie();
  if (value) cookie = value.split(';')[0];
  return text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text;
};
const signIn = () =>
  call(
    'POST',
    '/login/password',
    { email: EMAIL, password: PASSWORD },
    [302, 303],
  );
const waitFor = async (what, seconds, attempt) => {
  for (const end = Date.now() + seconds * 1000; ; ) {
    const value = await attempt();
    if (value) return value;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await new Promise(done => setTimeout(done, 2000));
  }
};

const steps = {
  async accounts(gateway, edge) {
    const account = { password: PASSWORD, confirmPassword: PASSWORD };
    await call('POST', '/register/password', { email: EMAIL, ...account });
    const enrol = async (instanceUid, role) =>
      (
        await call('POST', '/team/enrollment-tokens', {
          instanceUid,
          role,
          expiresInMinutes: 60,
        })
      ).token;
    const tokens = [await enrol(gateway, 'gateway'), await enrol(edge, 'edge')];
    console.log([...tokens, (await call('GET', '/team')).apiKey].join(' '));
  },

  async enrolled() {
    await signIn();
    await waitFor('both collectors to enrol', 180, async () => {
      const { data } = await call('GET', '/agents');
      return (
        data.length === 2 &&
        data.every(agent => agent.remoteConfigStatus?.status === 'APPLIED')
      );
    });
  },

  async revoke() {
    await signIn();
    for (const { id } of (await call('GET', '/team/enrollment-tokens')).data)
      await call('POST', `/team/enrollment-tokens/${id}/revoke`, {});
  },

  async objects() {
    await signIn();
    const invite = await call('POST', '/team/invitation', {
      email: 'analyst@example.com',
      role: 'analyst',
    });
    const token = new URL(invite.url).searchParams.get('token');
    const owner = cookie;
    cookie = ''; // or this would end the owner's session
    await call(
      'POST',
      `/team/setup/${token}`,
      { password: PASSWORD },
      [302, 303],
    );
    cookie = owner;
    await call('PATCH', '/team/name', { name: 'Rehearsal Security Team' });
    await call('PATCH', '/team/clickhouse-settings', {
      searchRowLimit: 250,
      queryTimeout: 45,
    });

    const { id: connection } = await call('POST', '/connections', {
      name: 'Events, with a stored password',
      host: 'http://ch-server:8123',
      username: 'api',
      password: 'api',
    });
    const source = await call('POST', '/sources', {
      name: 'Company logs',
      kind: 'log',
      connection,
      from: { databaseName: 'default', tableName: 'otel_logs' },
      timestampValueExpression: 'Timestamp',
      displayedTimestampValueExpression: 'Timestamp',
      implicitColumnExpression: 'Body',
      defaultTableSelectExpression: 'Timestamp,ServiceName,SeverityText,Body',
      bodyExpression: 'Body',
      serviceNameExpression: 'ServiceName',
      severityTextExpression: 'SeverityText',
      eventAttributesExpression: 'LogAttributes',
      resourceAttributesExpression: 'ResourceAttributes',
    });
    await call('POST', '/pipelines/secrets', {
      name: 'partner-feed',
      value: 'made-up-feed-password',
    });
    await call('POST', '/webhooks', {
      name: 'Security desk',
      service: 'generic',
      url: 'https://hooks.example.com/made-up',
      body: '{"text":"{{title}}"}',
    });
    const search = (name, where) =>
      call('POST', '/saved-search', {
        name,
        where,
        whereLanguage: 'lucene',
        select: 'Timestamp,ServiceName,SeverityText,Body',
        source: source.id,
        tags: ['rehearsal'],
        filters: [],
      });
    await search(
      'Mail relay warnings',
      'ServiceName:"mail-relay" SeverityText:"WARN"',
    );
    const signIns = await search(
      'Failed sign-ins',
      'ServiceName:"sign-in-test"',
    );
    const tile = (id, x, name, where) => ({
      id,
      x,
      y: 0,
      w: 12,
      h: 8,
      config: {
        name,
        source: source.id,
        displayType: 'line',
        select: [
          {
            aggFn: 'count',
            aggCondition: '',
            aggConditionLanguage: 'lucene',
            valueExpression: '',
          },
        ],
        where,
        whereLanguage: 'lucene',
        granularity: 'auto',
        groupBy: 'ServiceName',
      },
    });
    await call('POST', '/dashboards', {
      name: 'Security overview',
      tags: ['rehearsal'],
      tiles: [
        tile('all-events', 0, 'Events by service', ''),
        tile('errors', 12, 'Errors by service', 'SeverityText:"ERROR"'),
      ],
    });

    const rule = (
      await call('POST', '/detections', {
        name: 'Repeated failed sign-ins',
        source: 'saved_search',
        savedSearchId: signIns.id ?? signIns._id,
        channel: { type: null },
        interval: '1m',
        threshold: 3,
        thresholdType: 'above',
      })
    ).data;
    await call('POST', `/detections/${rule._id}/enabled`, {
      enabled: true,
      expectedVersion: rule.version,
    });
    const finding = await waitFor(
      'the detection to find something',
      240,
      async () => {
        sendFailedSignIns(3);
        const { data } = await call('GET', `/detections/${rule._id}/findings`);
        return data.find(row => row.state === 'ALERT');
      },
    );
    const opened = (
      await call('POST', '/cases', {
        name: 'Failed sign-ins from one address',
        summary: 'Made-up case for the restore rehearsal.',
      })
    ).data;
    await call('POST', `/cases/${opened._id}/findings`, {
      alertHistoryId: finding._id,
    });
    console.log('the original install is filled');
  },

  send(count) {
    sendFailedSignIns(Number(count));
  },

  // While a backup runs: keep making a secret, a detection and a case.
  async during(stopFile) {
    await signIn();
    const searches = await call('GET', '/saved-search');
    const { id, _id } = searches.find(row => row.name === 'Failed sign-ins');
    const run = `during-${Date.now()}-`;
    for (let number = 0; !existsSync(stopFile); number++) {
      const name = run + number;
      const started = Date.now();
      await call('POST', '/pipelines/secrets', {
        name,
        value: `value of ${name}`,
      });
      await call('POST', '/detections', {
        name,
        source: 'saved_search',
        savedSearchId: id ?? _id,
        channel: { type: null },
        interval: '1h',
        threshold: number + 1,
        thresholdType: 'above',
      });
      await call('POST', '/cases', { name, summary: `summary of ${name}` });
      console.log(JSON.stringify({ run, number, started, done: Date.now() }));
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  },

  // On the restored copy: each of those is whole, or not there at all.
  async whole(file) {
    await signIn();
    const made = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const list = async path => {
      const answer = await call('GET', path);
      return (Array.isArray(answer) ? answer : answer.data).filter(row =>
        row.name.startsWith(made[0].run),
      );
    };
    const secrets = await list('/pipelines/secrets');
    const detections = await list('/detections');
    const cases = await list('/cases');
    for (const row of detections)
      assert.equal(row.threshold, Number(row.name.split('-').pop()) + 1);
    for (const row of cases)
      assert.equal(row.summary, `summary of ${row.name}`);
    const counts = [secrets.length, detections.length, cases.length];
    // No gaps: what was made first is there, up to one moment.
    for (const rows of [secrets, detections, cases])
      assert.deepEqual(
        rows
          .map(row => Number(row.name.split('-').pop()))
          .sort((a, b) => a - b),
        rows.map((_, index) => index),
      );
    assert.ok(
      counts[0] >= counts[1] &&
        counts[1] >= counts[2] &&
        counts[2] >= counts[0] - 1,
    );
    assert.ok(
      counts[2] > 0 && counts[2] < made.length,
      `no moment in the middle: ${counts}`,
    );
    console.log(
      `${made.length} of each were made; the copy holds ${counts.join(', ')} secrets, detections and cases, all whole`,
    );
  },

  // On the restored copy: new logs must lead to a new finding, with no help.
  async detects() {
    await signIn();
    const since = new Date().toISOString();
    const { data } = await call('GET', '/detections');
    const rule = data.find(row => row.name === 'Repeated failed sign-ins');
    const finding = await waitFor('a new finding', 240, async () => {
      sendFailedSignIns(3);
      const found = await call('GET', `/detections/${rule._id}/findings`);
      return found.data.find(
        row => row.state === 'ALERT' && row.createdAt > since,
      );
    });
    console.log(`new finding at ${finding.createdAt}, asked since ${since}`);
    const connections = await call('GET', '/connections');
    const { id, _id } = connections.find(row => /password/.test(row.name));
    const answer = await fetch(`${url}/clickhouse-proxy/`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'text/plain',
        'x-hyperdx-connection-id': id ?? _id,
      },
      body: 'SELECT currentUser()',
    });
    const user = (await answer.text()).trim();
    assert.equal(user, 'api', `the stored password did not work: ${user}`);
    console.log('the connection with the encrypted password works');
  },
};

function sendFailedSignIns(count) {
  const script = `
    const records = Array.from({ length: ${count} }, (_, i) => ({
      timeUnixNano: Date.now() + '000000', severityText: 'WARN',
      body: { stringValue: 'made-up failed sign-in ' + i + ' from 192.0.2.44' } }));
    fetch('http://otel-collector:4318/v1/logs', { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: process.env.KEY },
      body: JSON.stringify({ resourceLogs: [{ resource: { attributes: [
        { key: 'service.name', value: { stringValue: 'sign-in-test' } }] },
        scopeLogs: [{ logRecords: records }] }] }) })
      .then(r => { if (!r.ok) throw new Error('intake answered ' + r.status) })
      .catch(e => { console.error(e.message); process.exit(1) })`;
  const [command, ...args] = process.env.SEND.split(' ');
  // The key goes through the environment, never the command line.
  const app = args.pop();
  execFileSync(command, [...args, '-e', 'KEY', app, 'node', '-e', script]);
}

// Only when run by itself, not when another script imports the account from here.
if (process.argv[1] === import.meta.filename)
  await steps[process.argv[2]](...process.argv.slice(3));
