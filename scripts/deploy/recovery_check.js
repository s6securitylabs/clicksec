// Runs inside the app container, with its instructions as JSON on standard input.
// It works through the web API only, so it does not depend on the database used.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const base = `http://127.0.0.1:${process.env.HYPERDX_API_PORT || 8000}`;
let cookie = '';

const request = async (path, options = {}) =>
  fetch(base + path, {
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
    ...options,
    headers: { cookie, ...options.headers },
  });
const get = async path => {
  const response = await request(path);
  if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
  const body = await response.json();
  return Array.isArray(body) ? body : (body.data ?? body);
};

const signIn = async () => {
  const response = await request('/login/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: input.email, password: input.password }),
  });
  const [value] = response.headers.getSetCookie();
  if (value) cookie = value.split(';')[0];
  return (await request('/me')).ok;
};

const actions = {
  content: async () => {
    const each = async (path, rows) => {
      const result = [];
      for (const row of rows) result.push(await get(`${path}/${row._id}`));
      return result;
    };
    return {
      team: [await get('/team')],
      members: await get('/team/members'),
      connections: await get('/connections'),
      sources: await get('/sources'),
      'saved searches': await get('/saved-search'),
      dashboards: await get('/dashboards'),
      detections: await each('/detections', await get('/detections')),
      cases: await each('/cases', await get('/cases')),
      'pipeline secrets': await get('/pipelines/secrets'),
    };
  },
  collectors: async () => {
    const agents = [];
    let cursor = '';
    do {
      const page = await (await request(`/agents?limit=50${cursor}`)).json();
      agents.push(...page.data);
      cursor = page.page.nextCursor
        ? `&cursor=${encodeURIComponent(page.page.nextCursor)}`
        : '';
    } while (cursor);
    const tokens = await get('/team/enrollment-tokens');
    return {
      agents: agents.map(({ instanceUid, role, lastSeen }) => ({
        instanceUid,
        role,
        lastSeen,
      })),
      tokens: tokens.map(token => token.id),
    };
  },
  executions: async () => {
    const enabled = (await get('/detections')).filter(row => row.enabled);
    const result = [];
    for (const { _id } of enabled)
      for (const row of await get(`/detections/${_id}/executions`))
        result.push({
          detection: _id,
          status: row.status,
          createdAt: row.createdAt,
        });
    return { enabled: enabled.length, executions: result };
  },
  sendLog: async () => {
    const { apiKey } = await get('/team');
    const text = value => ({ stringValue: value });
    const response = await fetch(`${input.intake}/v1/logs`, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json', authorization: apiKey },
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [
                { key: 'service.name', value: text('restore-check') },
              ],
            },
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: `${Date.now()}000000`,
                    severityText: 'INFO',
                    body: text(input.body),
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    return { status: response.status };
  },
};

const decryptAll = () => {
  const root = '/var/lib/clicksec/keystore';
  const { keys } = JSON.parse(fs.readFileSync(`${root}/manifest.json`, 'utf8'));
  let readable = 0;
  for (const secret of input.secrets) {
    const key = keys.find(item => item.id === secret.keyId);
    // age refuses anything that was changed or was encrypted for another key.
    const done =
      key &&
      spawnSync(
        '/opt/clicksec/bin/age',
        ['--decrypt', '--identity', `${root}/${key.privateFile}`],
        { input: Buffer.from(secret.ciphertext, 'base64') },
      );
    if (done && done.status === 0) readable += 1;
  }
  return { readable };
};

(async () => {
  if (input.action === 'decrypt') return decryptAll();
  const signedIn = await signIn();
  if (input.action === 'signIn' || !signedIn) return { signedIn };
  return { signedIn, value: await actions[input.action]() };
})().then(
  value => console.log(JSON.stringify(value)),
  error => {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  },
);
