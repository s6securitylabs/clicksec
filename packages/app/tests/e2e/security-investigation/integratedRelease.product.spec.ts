import { createHash, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { expect, request as createAPIRequest, test } from '@playwright/test';

import {
  restartOwnedPackagedApp,
  seedPackagedViewer,
} from './packagedTenantControl';
import { SecurityDashboardPage } from './SecurityDashboardPage';
import { SecurityDetectionPage } from './SecurityDetectionPage';
import { SecuritySearchPage } from './securitySearchPage';

const eventSchema = z.object({
  id: z.string(),
  body: z.string(),
  timestamp: z.string(),
  payloadSha256: z.string(),
  preparedAt: z.string(),
  deliveredAt: z.string().optional(),
});
const sessionSchema = z.object({
  baseURL: z.string().url(),
  cookie: z.string(),
  run: z.string(),
  sourceId: z.string(),
  sourceName: z.string(),
  savedSearchId: z.string(),
  webhookId: z.string(),
  predicate: z.string(),
  select: z.string(),
  initial: eventSchema,
  filtered: eventSchema,
  packagedRecovery: z.boolean().optional(),
  singleNodeArtifact: z.boolean().optional(),
});
const persistedSchema = z.object({
  rule: z
    .object({
      _id: z.string(),
      enabled: z.boolean(),
      state: z.string(),
      version: z.number(),
      interval: z.string(),
      query: z
        .object({ sourceId: z.string(), where: z.string() })
        .passthrough(),
    })
    .passthrough(),
  findings: z.array(
    z
      .object({
        state: z.string(),
        fired: z.boolean(),
        executionId: z.string(),
        ruleVersion: z.number(),
        lastValues: z.array(
          z.object({ count: z.number(), startTime: z.string() }),
        ),
      })
      .passthrough(),
  ),
  executions: z.array(
    z
      .object({
        _id: z.string(),
        status: z.string(),
        windowStart: z.string(),
        notifications: z.array(
          z.object({
            key: z.string(),
            group: z.string(),
            state: z.string(),
            targetId: z.string(),
            status: z.string(),
          }),
        ),
      })
      .passthrough(),
  ),
  receipts: z.array(
    z
      .object({
        key: z.string(),
        body: z.string(),
        acknowledgedStatus: z.literal(200),
      })
      .passthrough(),
  ),
});

function capturePublicQuery(
  request: Pick<
    import('@playwright/test').Request,
    'url' | 'headers' | 'postData'
  >,
) {
  const url = new URL(request.url());
  let sql = request.postData() ?? url.searchParams.get('query') ?? '';
  const fields = new Map<string, string>();
  const contentType = request.headers()['content-type'] ?? '';
  if (/^multipart\/form-data\b/i.test(contentType)) {
    const boundary = /\bboundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    if (!boundary) throw new Error('Missing public query multipart boundary');
    const parts = sql.split(`--${boundary[1] ?? boundary[2]}`);
    if (parts.shift() !== '' || !/^--\r?\n?$/.test(parts.pop() ?? ''))
      throw new Error('Incomplete public query multipart body');
    for (const part of parts) {
      const separator = part.indexOf('\r\n\r\n');
      const name = /^Content-Disposition: form-data; name="([^"]+)"\r?$/im.exec(
        part.slice(0, separator),
      )?.[1];
      if (
        separator < 0 ||
        !part.startsWith('\r\n') ||
        !part.endsWith('\r\n') ||
        !name ||
        (name !== 'query' && !/^param_[A-Za-z0-9_]+$/.test(name)) ||
        fields.has(name)
      )
        throw new Error('Ambiguous public query multipart field');
      fields.set(name, part.slice(separator + 4, -2));
    }
    if (!fields.has('query')) throw new Error('Missing public multipart SQL');
    sql = fields.get('query')!;
    const query = url.searchParams.get('query');
    if (query != null && query !== sql)
      throw new Error('Conflicting public multipart SQL');
  }
  const parameters: Record<string, string> = {};
  for (const key of new Set(
    [...sql.matchAll(/\{([A-Za-z0-9_]+):[^}]+\}/g)].map(value => value[1]),
  )) {
    const name = `param_${key}`;
    const values = url.searchParams.getAll(name);
    const field = fields.get(name);
    if (values.length > 1 || (field != null && values.some(v => v !== field)))
      throw new Error('Conflicting public query parameter');
    const value = field ?? values[0];
    if (value != null) parameters[name] = value;
  }
  const queryIds = url.searchParams.getAll('query_id');
  if (queryIds.length > 1) throw new Error('Ambiguous public query identity');
  return { sql, parameters, queryId: queryIds[0] ?? null };
}

test('multipart observation retains exact SQL and parameters and refuses ambiguity', () => {
  const sql = 'SELECT {database:Identifier}, {value:String} FORMAT JSON';
  const boundary = 'clickhouse-js-observation';
  const body = (fields: [string, string][]) =>
    fields
      .map(
        ([name, value]) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      )
      .join('') + `--${boundary}--\r\n`;
  const fields: [string, string][] = [
    ['query', sql],
    ['param_database', 'default'],
    ['param_value', 'original = value\nwith newline'],
  ];
  const request = (values = fields, search = '') => ({
    url: () => `http://127.0.0.1/api/clickhouse-proxy${search}`,
    headers: () => ({
      'content-type': `multipart/form-data; boundary="${boundary}"`,
    }),
    postData: () => body(values),
  });
  expect(capturePublicQuery(request())).toEqual({
    sql,
    parameters: {
      param_database: 'default',
      param_value: 'original = value\nwith newline',
    },
    queryId: null,
  });
  expect(() =>
    capturePublicQuery(request([...fields, ['param_value', 'other']])),
  ).toThrow();
  expect(() =>
    capturePublicQuery(request(fields, '?param_value=other')),
  ).toThrow();
  expect(
    capturePublicQuery({
      url: () =>
        'http://127.0.0.1/api/clickhouse-proxy?param_database=default&param_value=plain',
      headers: () => ({ 'content-type': 'text/plain' }),
      postData: () => sql,
    }),
  ).toEqual({
    sql,
    parameters: { param_database: 'default', param_value: 'plain' },
    queryId: null,
  });
});

test('public query identity is retained exactly and duplicates are refused', () => {
  const request = (suffix: string) => ({
    url: () => `http://127.0.0.1/api/clickhouse-proxy${suffix}`,
    headers: () => ({ 'content-type': 'text/plain' }),
    postData: () => 'SELECT 1 FORMAT JSON',
  });
  expect(
    capturePublicQuery(request('?query_id=captured-query-id')).queryId,
  ).toBe('captured-query-id');
  expect(() =>
    capturePublicQuery(request('?query_id=first&query_id=second')),
  ).toThrow('Ambiguous public query identity');
});

async function finishObservedResponse(
  page: import('@playwright/test').Page,
  response: import('@playwright/test').Response,
): Promise<string | Error | null> {
  const request = response.request();
  let failed!: (error: string) => void;
  const failure = new Promise<string>(resolve => {
    failed = resolve;
  });
  const onFailed = (value: import('@playwright/test').Request) => {
    if (value === request)
      failed(value.failure()?.errorText ?? 'Unknown transport failure');
  };
  // finished() settles successful bodies, but a cancelled body can wait until
  // target closure. Subscribe first, then check for an already-observed failure.
  page.on('requestfailed', onFailed);
  try {
    const existing = request.failure();
    if (existing) return existing.errorText;
    return await Promise.race([response.finished(), failure]);
  } finally {
    page.off('requestfailed', onFailed);
  }
}

test('an aborted response settles its observer before fixture closure', async ({
  browser,
}) => {
  const server = createServer((request, response) => {
    if (request.url === '/api/clickhouse-proxy') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('partial row'); // Keep the body open until real browser cancellation.
    } else if (request.url === '/completed') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"data":[]}');
    } else {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<html><body>Response completion control</body></html>');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  expect(address && typeof address !== 'string').toBe(true);
  const baseURL = `http://127.0.0.1:${(address as import('node:net').AddressInfo).port}`;
  const context = await browser.newContext();
  const page = await context.newPage();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await page.goto(baseURL);
    const listeners = (
      page as unknown as { listenerCount(event: 'requestfailed'): number }
    ).listenerCount('requestfailed');
    const receiving = page.waitForResponse(response =>
      response.url().endsWith('/api/clickhouse-proxy'),
    );
    await page.evaluate(() => {
      (window as any).completionAbort = new AbortController();
      void fetch('/api/clickhouse-proxy', {
        signal: (window as any).completionAbort.signal,
      }).catch(() => {});
    });
    const response = await receiving;
    const completion = finishObservedResponse(page, response);
    const failed = page.waitForEvent('requestfailed');
    await page.evaluate(() => (window as any).completionAbort.abort());
    const request = await failed;
    expect(request.failure()?.errorText).toBe('net::ERR_ABORTED');
    expect(
      await Promise.race([
        completion,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  'Cancelled response completion did not settle before fixture closure',
                ),
              ),
            1000,
          );
        }),
      ]),
    ).toBe('net::ERR_ABORTED');
    clearTimeout(timer);
    expect(page.isClosed()).toBe(false);
    expect(
      (
        page as unknown as { listenerCount(event: 'requestfailed'): number }
      ).listenerCount('requestfailed'),
    ).toBe(listeners);
    expect(await finishObservedResponse(page, response)).toBe(
      'net::ERR_ABORTED',
    );
    expect(
      (
        page as unknown as { listenerCount(event: 'requestfailed'): number }
      ).listenerCount('requestfailed'),
    ).toBe(listeners);
    const completed = page.waitForResponse(response =>
      response.url().endsWith('/completed'),
    );
    await page.evaluate(() =>
      fetch('/completed').then(response => response.text()),
    );
    const success = await completed;
    expect(await finishObservedResponse(page, success)).toBeNull();
    expect(await success.text()).toBe('{"data":[]}');
    expect(
      (
        page as unknown as { listenerCount(event: 'requestfailed'): number }
      ).listenerCount('requestfailed'),
    ).toBe(listeners);
  } finally {
    clearTimeout(timer);
    await context.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});

async function readbackOwnedQuery(
  request: import('@playwright/test').APIRequestContext,
  baseURL: string,
  ownedConnectionIds: readonly string[],
  failure: {
    probeId: string;
    sql: string;
    parameters?: Record<string, string>;
    connectionId?: string | null;
    queryId?: string | null;
  },
  queryReadbacks: Record<string, unknown>[],
) {
  expect(failure.connectionId).toBeTruthy();
  expect(ownedConnectionIds).toContain(failure.connectionId);
  const connectionId = failure.connectionId!;
  const url = new URL(`${baseURL}/api/clickhouse-proxy`);
  url.searchParams.set('readonly', '2');
  if (failure.queryId) url.searchParams.set('query_id', failure.queryId);
  const keys = new Set(
    [...failure.sql.matchAll(/\{([A-Za-z0-9_]+):[^}]+\}/g)].map(
      value => value[1],
    ),
  );
  for (const key of keys)
    expect(failure.parameters?.[`param_${key}`]).toBeDefined();
  for (const [key, value] of Object.entries(failure.parameters ?? {}))
    url.searchParams.set(key, value);
  const readback: Record<string, unknown> = {
    failedProbeId: failure.probeId,
    queryId: failure.queryId ?? null,
    sql: failure.sql,
    parameters: failure.parameters,
    connectionId,
    startedAt: new Date().toISOString(),
  };
  queryReadbacks.push(readback);
  let response;
  try {
    response = await request.post(url.href, {
      headers: {
        'content-type': 'text/plain',
        'x-hyperdx-connection-id': connectionId!,
      },
      data: failure.sql,
      timeout: 30000,
    });
  } catch {
    readback.error =
      'Request-bound readback transport did not complete within 30 seconds';
    throw new Error('Request-bound readback transport incomplete');
  }
  const body = await response.text();
  Object.assign(readback, {
    status: response.status(),
    body,
    completedAt: new Date().toISOString(),
    elapsedMs: Date.now() - Date.parse(String(readback.startedAt)),
    bodySha256: createHash('sha256').update(body).digest('hex'),
  });
  expect(response.status()).toBe(200);
  if (/FORMAT JSONCompactEachRowWithNamesAndTypes/.test(failure.sql)) {
    const lines = body
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    const names = z.array(z.string()).parse(lines[0]);
    expect(z.array(z.string()).parse(lines[1])).toHaveLength(names.length);
    for (const row of lines.slice(2))
      expect(z.array(z.unknown()).parse(row)).toHaveLength(names.length);
  } else if (/FORMAT JSONEachRow/.test(failure.sql)) {
    for (const line of body.trim() ? body.trim().split('\n') : []) {
      const value = JSON.parse(line);
      expect(
        value !== null && typeof value === 'object' && !Array.isArray(value),
      ).toBe(true);
    }
  } else
    expect(
      z.object({ data: z.array(z.unknown()) }).parse(JSON.parse(body)).data,
    ).toBeDefined();
}

async function replayEveryOwnedQuery(
  request: import('@playwright/test').APIRequestContext,
  baseURL: string,
  ids: readonly string[],
  failures: Parameters<typeof readbackOwnedQuery>[3][],
  receipts: Record<string, unknown>[],
) {
  const errors: { probeId: string; message: string }[] = [];
  for (const failure of failures) {
    try {
      await readbackOwnedQuery(request, baseURL, ids, failure, receipts);
    } catch (error) {
      errors.push({
        probeId: failure.probeId,
        message:
          error instanceof Error ? error.message : 'Replay assertion failed',
      });
    }
  }
  expect(
    errors,
    'Every failure in the closed observer filter must complete its exact replay',
  ).toEqual([]);
}

async function readConnectionOwnership(
  request: import('@playwright/test').APIRequestContext,
  baseURL: string,
  configuredConnectionId: string,
) {
  const me = await request.get(`${baseURL}/api/me`);
  expect(me.status()).toBe(200);
  const owner = z
    .object({ id: z.string(), team: z.object({ id: z.string() }) })
    .parse(await me.json());
  const response = await request.get(`${baseURL}/api/connections`);
  expect(response.status()).toBe(200);
  // Keep only owner-readable identity metadata; never retain connection credentials.
  const connections = z
    .array(z.object({ id: z.string(), team: z.string(), name: z.string() }))
    .parse(await response.json());
  for (const connection of connections)
    expect(connection.team).toBe(owner.team.id);
  const ids = connections.map(connection => connection.id);
  expect(ids).toContain(configuredConnectionId);
  return { owner, configuredConnectionId, connections, ids };
}

test('exact replay uses the captured owner connection and refuses an unlisted connection', async () => {
  const calls: { url: string; options: any }[] = [];
  const request = {
    post: async (url: string, options: any) => {
      calls.push({ url, options });
      return { status: () => 200, text: async () => '{"data":[{"value":1}]}' };
    },
  } as unknown as import('@playwright/test').APIRequestContext;
  const failure = {
    probeId: 'exact-failure',
    connectionId: 'owner-default',
    queryId: 'original-query-id',
    sql: 'SELECT {value:Int32} FORMAT JSON',
    parameters: { param_value: '1' },
  };
  const receipts: Record<string, unknown>[] = [];
  await readbackOwnedQuery(
    request,
    'http://127.0.0.1',
    ['owner-proof', 'owner-default'],
    failure,
    receipts,
  );
  expect(calls).toHaveLength(1);
  expect(calls[0].options.headers['x-hyperdx-connection-id']).toBe(
    failure.connectionId,
  );
  expect(calls[0].options.data).toBe(failure.sql);
  expect(new URL(calls[0].url).searchParams.get('param_value')).toBe('1');
  expect(new URL(calls[0].url).searchParams.get('query_id')).toBe(
    failure.queryId,
  );
  expect(receipts[0]).toMatchObject({
    failedProbeId: failure.probeId,
    connectionId: failure.connectionId,
    queryId: failure.queryId,
    status: 200,
    body: '{"data":[{"value":1}]}',
  });
  await expect(
    readbackOwnedQuery(
      request,
      'http://127.0.0.1',
      ['owner-proof'],
      failure,
      [],
    ),
  ).rejects.toThrow();
  expect(calls).toHaveLength(1);
});

test('the closed failure filter completes later exact replays after an earlier refusal', async () => {
  const calls: string[] = [];
  const request = {
    post: async (_url: string, options: any) => {
      calls.push(options.data);
      return {
        status: () => (calls.length === 1 ? 403 : 200),
        text: async () =>
          calls.length === 1
            ? '{"message":"Only a single read query is allowed"}'
            : '{"data":[]}',
      };
    },
  } as unknown as import('@playwright/test').APIRequestContext;
  const failures = [1, 2].map(n => ({
    probeId: `failure-${n}`,
    connectionId: 'owner',
    sql: `SELECT ${n} FORMAT JSON`,
    parameters: {},
  }));
  const receipts: Record<string, unknown>[] = [];
  await expect(
    replayEveryOwnedQuery(
      request,
      'http://127.0.0.1',
      ['owner'],
      failures,
      receipts,
    ),
  ).rejects.toThrow('Every failure');
  expect(calls).toEqual(failures.map(value => value.sql));
  expect(receipts.map(value => value.status)).toEqual([403, 200]);
});

function isNavigationCancellation(
  failure: { error: string; startedAt: string; failedAt: string },
  navigationEvents: { at: string }[],
) {
  if (failure.error !== 'net::ERR_ABORTED') return false;
  return navigationEvents.some(event => {
    const navigation = Date.parse(event.at);
    const start = Date.parse(failure.startedAt);
    const failed = Date.parse(failure.failedAt);
    return (
      (navigation >= start && Math.abs(navigation - failed) <= 1000) ||
      (navigation <= start &&
        start - navigation <= 1000 &&
        failed - start <= 1000)
    );
  });
}

test('navigation cancellation accounts for the captured post-navigation query and rejects unrelated failures', () => {
  const failure = {
    startedAt: '2026-10-11T08:32:52.619Z',
    failedAt: '2026-10-11T08:32:52.789Z',
    error: 'net::ERR_ABORTED',
  };
  const navigation = [{ at: '2026-10-11T08:32:51.868Z' }];
  expect(isNavigationCancellation(failure, navigation)).toBe(true);
  expect(
    isNavigationCancellation(
      { ...failure, error: 'net::ERR_FAILED' },
      navigation,
    ),
  ).toBe(false);
  expect(
    isNavigationCancellation(
      { ...failure, failedAt: '2026-10-11T08:32:53.620Z' },
      navigation,
    ),
  ).toBe(false);
  expect(
    isNavigationCancellation(failure, [{ at: '2026-10-11T08:32:50.868Z' }]),
  ).toBe(false);
});

async function settleObserverReads(reads: Promise<void>[]) {
  for (;;) {
    const count = reads.length;
    await Promise.allSettled(reads);
    if (reads.length === count) return;
  }
}

function observePendingProxyRequests(page: import('@playwright/test').Page) {
  const pending = new Set<import('@playwright/test').Request>();
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/clickhouse-proxy')
      pending.add(request);
  });
  page.on('requestfinished', request => pending.delete(request));
  page.on('requestfailed', request => pending.delete(request));
  return pending;
}

test('dashboard Live control excludes event-detail buttons containing live text', async ({
  page,
}) => {
  await page.setContent(`
    <button title="Enable auto-refresh"
      onclick="this.title = 'Disable auto-refresh'">Live</button>
    <button aria-label="View details for log entry"
      onclick="document.body.dataset.rowClicked = 'true'">ui-search-live</button>
  `);
  const dashboard = new SecurityDashboardPage(page, 'http://127.0.0.1');
  await expect(page.locator('button:has-text("Live")')).toHaveCount(2);
  await expect(dashboard.live).toHaveCount(1);
  await dashboard.enableLive();
  await expect(page.locator('body')).not.toHaveAttribute('data-row-clicked');
});

test('one normal packaged candidate routes its generated IDs through search, dashboard and acknowledged alert recovery', async ({
  browser,
  request,
}, testInfo) => {
  const control = process.env.CLICKSEC_RELEASE_CONTROL_URL;
  expect(
    control,
    'Run only through the owning integrated collector proof',
  ).toBeTruthy();
  const command = async (path: string, body?: unknown) => {
    const response =
      body === undefined
        ? await request.get(`${control}/${path}`)
        : await request.post(`${control}/${path}`, {
            data: body,
            timeout: path === 'recover' ? 600000 : 90000,
          });
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  };
  const session = sessionSchema.parse(await command('session'));
  const context = await browser.newContext();
  const page = await context.newPage();
  const pendingProxyRequests = observePendingProxyRequests(page);
  let readbackContext: import('@playwright/test').APIRequestContext | undefined;

  const pageErrors: string[] = [];
  const queries: {
    sql: string;
    queryId?: string | null;
    startedAt?: string;
    status: number;
    receivedHeadersAt: string;
    completedAt?: string;
    connectionId?: string;
    parameters?: Record<string, string>;
    probeId: string;
    endpoint: string;
    body?: string;
    phase: string;
  }[] = [];
  let queryPhase = 'investigation';
  const queryPhases = new WeakMap<import('@playwright/test').Request, string>();
  page.on('request', request => queryPhases.set(request, queryPhase));
  const responseBodies: Promise<void>[] = [];
  const outages: { stage: string; startedAt: string; endedAt?: string }[] = [];
  const offlineScopes: { startedAt: string; endedAt?: string }[] = [];
  const navigationEvents: { at: string; path: string }[] = [];
  const failedRequests: {
    startedAt: string;
    failedAt: string;
    phase: string;
    error: string;
    sql: string;
    connectionId: string | null;
    fixtureCleanup: boolean;
    probeId: string;
    queryId: string | null;
    parameters: Record<string, string>;
  }[] = [];
  let closingFixture = false;
  const requestStarts = new WeakMap<
    import('@playwright/test').Request,
    string
  >();
  page.on('request', request =>
    requestStarts.set(request, new Date().toISOString()),
  );
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame() && frame.url().startsWith(session.baseURL))
      navigationEvents.push({
        at: new Date().toISOString(),
        path: new URL(frame.url()).pathname,
      });
  });
  page.on('requestfailed', request => {
    if (new URL(request.url()).pathname !== '/api/clickhouse-proxy') return;
    const { sql, parameters, queryId } = capturePublicQuery(request);
    failedRequests.push({
      startedAt: requestStarts.get(request) ?? '',
      failedAt: new Date().toISOString(),
      phase: queryPhases.get(request) ?? 'unattributed',
      error: request.failure()?.errorText ?? 'Unknown transport failure',
      sql,
      queryId,
      connectionId: request.headers()['x-hyperdx-connection-id'] ?? null,
      fixtureCleanup: closingFixture,
      probeId: `browser-transport-${failedRequests.length + 1}`,
      parameters,
    });
  });
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/api/clickhouse-proxy') {
      const receipt: (typeof queries)[number] = {
        ...capturePublicQuery(response.request()),
        status: response.status(),
        startedAt: requestStarts.get(response.request()),
        receivedHeadersAt: new Date().toISOString(),
        probeId: `browser-response-${queries.length + 1}`,
        endpoint: '/api/clickhouse-proxy',
        body: undefined as string | undefined,
        phase: queryPhases.get(response.request()) ?? 'unattributed',
      };
      queries.push(receipt);
      if (!response.ok() || /mapKeys|arrayJoin/.test(receipt.sql)) {
        responseBodies.push(
          (async () => {
            receipt.connectionId =
              response.request().headers()['x-hyperdx-connection-id'] ??
              undefined;
            receipt.parameters = capturePublicQuery(
              response.request(),
            ).parameters;
            if (await finishObservedResponse(page, response))
              throw new Error('Incomplete proxy transport');
            receipt.body = await response.text();
            receipt.completedAt = new Date().toISOString();
          })().catch(() => {
            receipt.body = '<response canceled before body read>';
          }),
        );
      }
    }
  });
  // No telemetry or external delivery is allowed from this local proof browser.
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === session.baseURL ||
      ['data:', 'blob:'].includes(url.protocol)
      ? route.continue()
      : route.abort();
  });
  const evidence: Record<string, unknown> = {
    run: session.run,
    sourceId: session.sourceId,
  };
  const produce = async (id: string) =>
    eventSchema.parse(await command('produce', { id }));
  const readDetection = async (id: string) =>
    persistedSchema.parse(await command('snapshot', { id }));
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`);
    await page.screenshot({ fullPage: true, path });
    await testInfo.attach(name, { path, contentType: 'image/png' });
  };
  try {
    const noSession = await page.request.get(`${session.baseURL}/api/me`);
    expect([401, 403]).toContain(noSession.status());
    evidence.sessionNegativeControl = noSession.status();
    const separator = session.cookie.indexOf('=');
    await context.addCookies([
      {
        name: session.cookie.slice(0, separator),
        value: session.cookie.slice(separator + 1),
        url: session.baseURL,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    const me = await page.request.get(`${session.baseURL}/api/me`);
    expect(me.status()).toBe(200);
    const identitySchema = z.object({
      id: z.string(),
      team: z.object({ id: z.string() }),
    });
    const ownerIdentity = identitySchema.parse(await me.json());
    evidence.authenticatedOwner = ownerIdentity.id;
    evidence.authenticatedTeam = ownerIdentity.team.id;

    const search = new SecuritySearchPage(
      page,
      session.baseURL,
      session.savedSearchId,
    );
    const preparedOffline = eventSchema.parse(
      await command('prepare-event', { id: 'ui-search-offline' }),
    );
    expect(preparedOffline.deliveredAt).toBeUndefined();
    const window = {
      from:
        Math.floor(Number(BigInt(session.initial.timestamp) / 1_000_000_000n)) *
          1000 -
        60000,
      to:
        Number(BigInt(preparedOffline.timestamp) / 1_000_000_000n + 1n) * 1000,
    };
    expect(BigInt(preparedOffline.timestamp)).toBeGreaterThan(
      BigInt(window.from) * 1_000_000n,
    );
    expect(BigInt(preparedOffline.timestamp)).toBeLessThan(
      BigInt(window.to) * 1_000_000n,
    );
    // Wait for this real endpoint to become historical; never override the clock.
    await expect.poll(() => Date.now()).toBeGreaterThan(window.to + 1000);
    await search.openFixedWindow(window);
    await search.expectSecurityBrand();
    await expect(search.body(session.initial.body)).toBeVisible();

    // Exercise the actual metadata-backed editor before saving this search.
    const language = page.getByRole('combobox', { name: 'Query language' });
    await language.click();
    await page.getByRole('option', { name: 'Lucene', exact: true }).click();
    const input = page.getByTestId('search-input');
    await input.fill('LogAttributes.proof.event_id:');
    const suggestionText = 'LogAttributes.proof.event_id:"ui-initial"';
    const suggestion = page.getByRole('button', {
      name: suggestionText,
      exact: true,
    });
    await expect(suggestion).toBeVisible();
    const typed = await input.inputValue();
    await suggestion.click();
    await expect(input).toHaveValue(suggestionText);
    evidence.autocomplete = {
      typed,
      suggestion: suggestionText,
      accepted: await input.inputValue(),
    };
    // Restore the authored SQL through normal navigation before saving it.
    await search.openFixedWindow(window);
    await expect(search.body(session.initial.body)).toBeVisible();

    const sourceResponse = await page.request.get(
      `${session.baseURL}/api/sources`,
    );
    expect(sourceResponse.status()).toBe(200);
    const sources = z
      .array(
        z
          .object({
            id: z.string(),
            connection: z.string(),
          })
          .passthrough(),
      )
      .parse(await sourceResponse.json());
    const connectionId = sources.find(
      value => value.id === session.sourceId,
    )?.connection;
    expect(connectionId).toBeTruthy();
    const ownership = await readConnectionOwnership(
      page.request,
      session.baseURL,
      connectionId!,
    );
    expect(ownership.owner).toEqual(ownerIdentity);
    const ownedConnectionIds = ownership.ids;
    evidence.connectionOwnership = {
      ...ownership,
      sources: sources.map(({ id, connection }) => ({ id, connection })),
    };
    const unauthenticated = await createAPIRequest.newContext({
      timeout: 30000,
    });
    const ownerControls: Record<string, unknown>[] = [];
    evidence.ownerConnectionControls = ownerControls;
    try {
      for (const id of ownedConnectionIds) {
        const options = {
          headers: {
            'content-type': 'text/plain',
            'x-hyperdx-connection-id': id,
          },
          data: 'SELECT 1',
        };
        const allowed = await page.request.post(
          `${session.baseURL}/api/clickhouse-proxy`,
          options,
        );
        const refused = await unauthenticated.post(
          `${session.baseURL}/api/clickhouse-proxy`,
          options,
        );
        ownerControls.push({
          connectionId: id,
          ownerStatus: allowed.status(),
          ownerBody: await allowed.text(),
          unauthenticatedStatus: refused.status(),
          unauthenticatedBody: await refused.text(),
        });
        expect(allowed.status()).toBe(200);
        expect([401, 403]).toContain(refused.status());
      }
    } finally {
      await unauthenticated.dispose();
    }
    const boundaryReceipts: {
      sql: string;
      status: number;
      body: string;
      endpoint: string;
    }[] = [];
    evidence.readOnly = boundaryReceipts;
    for (const sql of [
      'SELECT 1',
      "SELECT getSetting('readonly') FORMAT JSONEachRow",
      "INSERT INTO default.otel_logs (Body) VALUES ('forbidden-product-write')",
      'ALTER TABLE default.otel_logs DELETE WHERE 1',
      'DROP TABLE default.otel_logs',
      'SELECT 1; DROP TABLE default.otel_logs',
      "SELECT 1 INTO OUTFILE '/tmp/forbidden-product-write'",
      'SELECT 1 SETTINGS readonly=0',
    ]) {
      const response = await page.request.post(
        `${session.baseURL}/api/clickhouse-proxy?readonly=0&READONLY=0`,
        {
          headers: {
            'content-type': 'text/plain',
            'x-hyperdx-connection-id': connectionId!,
          },
          data: sql,
        },
      );
      boundaryReceipts.push({
        sql,
        status: response.status(),
        body: await response.text(),
        endpoint: '/api/clickhouse-proxy?readonly=0&READONLY=0',
      });
      if (sql === 'SELECT 1 SETTINGS readonly=0') {
        expect(response.status()).toBeGreaterThanOrEqual(400);
        expect(await response.text()).toMatch(
          /Code:\s*164\b[\s\S]*\(READONLY\)/,
        );
      } else {
        expect(response.status()).toBe(
          sql === 'SELECT 1' || sql.startsWith('SELECT getSetting') ? 200 : 403,
        );
        if (response.status() === 403)
          expect(await response.json()).toEqual({
            message: 'Only a single read query is allowed',
          });
        if (sql.startsWith('SELECT getSetting')) {
          expect(Object.values(JSON.parse(await response.text()))).toEqual([2]);
        }
      }
    }
    if (session.packagedRecovery || session.singleNodeArtifact) {
      const other = await browser.newContext();
      try {
        const fixturePassword = `LocalProof#Aa1${randomBytes(16).toString('hex')}`;
        expect(session.packagedRecovery || session.singleNodeArtifact).toBe(
          true,
        );
        const controlIdentity = await seedPackagedViewer(
          session.run,
          `other-${session.run}@example.invalid`,
          fixturePassword,
        );
        const authenticated = await other.request.post(
          `${session.baseURL}/api/login/password`,
          {
            data: {
              email: `other-${session.run}@example.invalid`,
              password: fixturePassword,
            },
            timeout: 60000,
          },
        );
        expect(authenticated.status()).toBe(200);
        const otherMe = await other.request.get(`${session.baseURL}/api/me`);
        expect(otherMe.status()).toBe(200);
        const otherIdentity = identitySchema.parse(await otherMe.json());
        expect(otherIdentity.id).toBe(controlIdentity.userId);
        expect(otherIdentity.team.id).toBe(controlIdentity.teamId);
        expect(otherIdentity.id).not.toBe(ownerIdentity.id);
        expect(otherIdentity.team.id).not.toBe(ownerIdentity.team.id);
        const checks: Record<string, unknown>[] = [];
        evidence.crossTenant = {
          owner: ownerIdentity,
          other: otherIdentity,
          controlIdentity,
          checks,
          endpoint: '/api/clickhouse-proxy',
        };
        for (const id of ownedConnectionIds) {
          const crossTenant = await other.request.post(
            `${session.baseURL}/api/clickhouse-proxy`,
            {
              headers: {
                'content-type': 'text/plain',
                'x-hyperdx-connection-id': id,
              },
              data: 'SELECT 1',
            },
          );
          const body = await crossTenant.text();
          checks.push({ connectionId: id, status: crossTenant.status(), body });
          Object.assign(evidence.crossTenant as object, {
            status: crossTenant.status(),
            body,
          });
          expect(crossTenant.status()).toBe(404);
          expect(body).toBe('Connection not found');
        }
        if (session.singleNodeArtifact) {
          const checks: Record<string, unknown>[] = [];
          evidence.profileIsolation = checks;
          // An authenticated owner and a real foreign-team viewer both hit the
          // backend exclusion boundary; UI visibility is not the security gate.
          for (const [actor, client] of [
            ['owner', page.request],
            ['foreign-viewer', other.request],
          ] as const) {
            for (const [endpoint, method, data] of [
              ['/fleet-config', 'PUT', {}],
              ['/fleet-config/rollouts', 'POST', {}],
              ['/pipelines', 'POST', {}],
              ['/governance/usage', 'GET', undefined],
              ['/governance/storage-policy', 'GET', undefined],
              ['/cases', 'POST', {}],
              ['/detections', 'POST', { correlation: {} }],
              ['/alerts/preview', 'POST', { definition: { correlation: {} } }],
            ] as const) {
              const response = await client.fetch(
                `${session.baseURL}/api${endpoint}`,
                { method, data },
              );
              const body = await response.text();
              checks.push({
                actor,
                endpoint,
                method,
                status: response.status(),
                body,
              });
              expect(response.status()).toBe(404);
              expect(JSON.parse(body)).toEqual({
                message: 'Unavailable in the single-node profile',
              });
            }
          }
          // Same actor, exact original core route and foreign owned Connection.
          const core = await other.request.get(
            `${session.baseURL}/api/saved-search`,
          );
          expect(core.status()).toBe(200);
          expect(await core.json()).toEqual([]);
          evidence.foreignSavedSearch = { status: core.status(), count: 0 };
        }
      } finally {
        await other.close();
      }
    } else {
      evidence.crossTenant = {
        status: 'NOT EXERCISED',
        boundary:
          'Compiled-model control requires the owning packaged installation',
      };
    }
    evidence.readOnly = boundaryReceipts;
    if (!session.singleNodeArtifact) {
      const policyResponse = await page.request.get(
        `${session.baseURL}/api/governance/storage-policy`,
      );
      expect(policyResponse.status()).toBe(200);
      const policy = z
        .object({ version: z.number() })
        .parse(await policyResponse.json());
      const retentionControls: {
        endpoint: string;
        status: number;
        body: string;
      }[] = [];
      evidence.retention = {
        status: 'BLOCK',
        controls: retentionControls,
        boundary:
          'Default packaged storage lacks managed hot/archive hold protection; no expiry proved',
      };
      for (const endpoint of ['retention-jobs', 'storage-policy/holds']) {
        const response = await page.request.post(
          `${session.baseURL}/api/governance/${endpoint}`,
          {
            data: {
              expectedVersion: policy.version,
              reason: 'Isolated packaged retention boundary check',
            },
          },
        );
        retentionControls.push({
          endpoint,
          status: response.status(),
          body: await response.text(),
        });
        expect(response.status()).toBe(503);
        expect(await response.json()).toEqual({
          message:
            endpoint === 'retention-jobs'
              ? 'Retention storage unavailable'
              : 'Protection unavailable',
        });
      }
      evidence.retention = {
        status: 'BLOCK',
        controls: retentionControls,
        boundary:
          'Default packaged storage lacks managed hot/archive hold protection; no expiry proved',
      };
    } else {
      evidence.retention = {
        status: 'HELD',
        controls: [],
        boundary:
          'No retention mutation attempted; M2 expiry and M3 complete restore remain open',
      };
    }

    await expect(search.body(session.filtered.body)).toBeHidden();
    const searchEvidence: Record<string, unknown> = {
      fixedWindow: window,
      preparedOffline,
    };
    evidence.search = searchEvidence;
    const copyName = `Release saved search ${session.run}`;
    const saved = await search.saveAsNewSearch(copyName);
    expect(saved.status()).toBe(200);
    const copy = z
      .object({
        id: z.string(),
        name: z.string(),
        source: z.string(),
        select: z.string(),
        where: z.string(),
        whereLanguage: z.literal('sql'),
      })
      .passthrough()
      .parse(await saved.json());
    expect(copy).toMatchObject({
      name: copyName,
      source: session.sourceId,
      select: session.select,
      where: session.predicate,
    });
    const savedSearch = new SecuritySearchPage(page, session.baseURL, copy.id);
    // Saving intentionally performs a full document reload after the POST returns.
    await expect(page).toHaveURL(url => url.pathname === `/search/${copy.id}`);
    await expect(savedSearch.savedSearchName).toHaveText(copyName);
    await expect(savedSearch.body(session.initial.body)).toBeVisible();
    evidence.savedSearchNavigation = {
      url: page.url(),
      name: await savedSearch.savedSearchName.textContent(),
      completedAt: new Date().toISOString(),
    };
    await savedSearch.openFixedWindow(window);
    await expect(savedSearch.body(session.initial.body)).toBeVisible();
    await savedSearch.expectFixedWindow(window);
    for (const column of session.select.split(',').map(value => value.trim())) {
      await expect(
        savedSearch.rows.getByRole('columnheader').filter({ hasText: column }),
      ).toBeVisible();
    }
    evidence.reopenedSearchColumns = await savedSearch.rows
      .getByRole('columnheader')
      .allTextContents();
    await expect(savedSearch.body(preparedOffline.body)).toBeHidden();
    const offlineScope = {
      startedAt: new Date().toISOString(),
      endedAt: undefined as string | undefined,
    };
    offlineScopes.push(offlineScope);
    await savedSearch.setOffline(true);
    const offlineAt = new Date().toISOString();
    evidence.offlineAt = offlineAt;
    const disconnected = eventSchema.parse(
      await command('deliver-event', { id: preparedOffline.id }),
    );
    searchEvidence.offline = disconnected;
    searchEvidence.offlineAt = offlineAt;
    expect(disconnected).toMatchObject(preparedOffline);
    expect(disconnected.deliveredAt).toBeTruthy();
    await expect(savedSearch.body(disconnected.body)).toBeHidden();
    const reconnectedAt = new Date().toISOString();
    searchEvidence.reconnectedAt = reconnectedAt;
    await savedSearch.reconnectAndWaitForRows();
    offlineScope.endedAt = new Date().toISOString();
    await expect(savedSearch.body(disconnected.body)).toBeVisible();
    await savedSearch.expectFixedWindow(window);
    await savedSearch.openLiveTail();
    await expect(savedSearch.body(session.initial.body)).toBeVisible();
    await savedSearch.selectOneSecondCadence();
    const searchLive = await produce('ui-search-live');
    searchEvidence.live = searchLive;
    await expect(savedSearch.body(searchLive.body)).toBeVisible();
    await expect(savedSearch.body(session.filtered.body)).toBeHidden();
    await savedSearch.expectLiveTail();
    const pausedWindow = await savedSearch.pauseByExpanding(searchLive.body);
    searchEvidence.pausedWindow = pausedWindow;
    const pausedArrival = await produce('ui-search-paused');
    searchEvidence.pausedArrival = pausedArrival;
    expect(BigInt(pausedArrival.timestamp)).toBeGreaterThan(
      BigInt(pausedWindow.to) * 1_000_000n,
    );
    const pauseSamples: string[] = [];
    searchEvidence.pauseSamples = pauseSamples;
    for (let opportunity = 0; opportunity < 3; opportunity++) {
      await page.waitForTimeout(1000);
      await expect(savedSearch.body(pausedArrival.body)).toBeHidden();
      await savedSearch.expectPaused(pausedWindow);
      pauseSamples.push(new Date().toISOString());
    }
    await savedSearch.resume();
    await expect(savedSearch.body(pausedArrival.body)).toBeVisible();
    await expect(savedSearch.body(session.filtered.body)).toBeHidden();
    await screenshot('integrated-search-live');
    Object.assign(searchEvidence, {
      copyId: copy.id,
      predicate: copy.where,
      fixedWindow: window,
      preparedOffline,
      offlineAt,
      reconnectedAt,
      offline: disconnected,
      live: searchLive,
      pausedWindow,
      pausedArrival,
      pauseSamples,
    });

    const dashboard = new SecurityDashboardPage(
      page,
      session.baseURL,
      session.run,
    );
    await dashboard.goto();
    const created = await dashboard.createSaved();
    expect(created.status()).toBe(200);
    const dashboardCreated = z
      .object({ id: z.string(), name: z.string() })
      .passthrough()
      .parse(await created.json());
    const dashboardId = dashboard.getCurrentDashboardId();
    expect(dashboardId).toBe(dashboardCreated.id);
    const dashboardName = `Release dashboard ${session.run}`;
    expect(
      (
        await dashboard.nameDashboard(dashboardCreated.name, dashboardName)
      ).status(),
    ).toBe(200);
    await dashboard.useRollingWindow();
    await dashboard.authorEventTile(
      'Release collector events',
      session.sourceName,
      session.select,
      session.predicate,
    );
    await dashboard.runPreview();
    await expect(dashboard.previewBody(session.initial.body)).toBeVisible();
    await expect(dashboard.previewBody(session.filtered.body)).toBeHidden();
    await dashboard.saveEventTile();
    await expect(dashboard.body(session.initial.body)).toBeVisible();
    const dashboardsResponse = await page.request.get(
      `${session.baseURL}/api/dashboards`,
    );
    expect(dashboardsResponse.status()).toBe(200);
    const dashboards = z
      .array(
        z
          .object({
            id: z.string(),
            name: z.string(),
            tiles: z.array(
              z
                .object({
                  config: z
                    .object({
                      source: z.string(),
                      where: z.string(),
                      select: z.string(),
                    })
                    .passthrough(),
                })
                .passthrough(),
            ),
          })
          .passthrough(),
      )
      .parse(await dashboardsResponse.json());
    const persisted = dashboards.find(value => value.id === dashboardId);
    const dashboardEvidence: Record<string, unknown> = { persisted };
    evidence.dashboard = dashboardEvidence;
    evidence.dashboardId = dashboardId;
    expect(persisted?.name).toBe(dashboardName);
    expect(persisted?.tiles).toHaveLength(1);
    expect(persisted?.tiles[0].config).toMatchObject({
      source: session.sourceId,
      where: session.predicate,
      select: session.select,
    });
    await dashboard.reload();
    await expect(dashboard.getDashboardHeading(dashboardName)).toBeVisible();
    await expect(dashboard.body(session.initial.body)).toBeVisible();
    await expect(dashboard.body(session.filtered.body)).toBeHidden();
    const manual = await produce('ui-dashboard-manual');
    dashboardEvidence.manual = manual;
    await expect(dashboard.body(manual.body)).toBeHidden();
    await dashboard.refreshManually();
    await expect(dashboard.body(manual.body)).toBeVisible();
    await dashboard.enableLive();
    const liveRows = dashboard.waitForLiveRows();
    const dashboardLive = await produce('ui-dashboard-live');
    dashboardEvidence.live = dashboardLive;
    await liveRows;
    await expect(dashboard.body(dashboardLive.body)).toBeVisible();
    await expect(dashboard.body(session.filtered.body)).toBeHidden();
    await screenshot('integrated-dashboard-live');
    evidence.dashboardId = dashboardId;
    evidence.dashboard = { persisted, manual, live: dashboardLive };

    if (session.packagedRecovery) {
      const recoveryStages: {
        stage: string;
        event: z.infer<typeof eventSchema>;
        retainedWindow: { from: number; to: number };
      }[] = [];
      evidence.packagedRecovery = recoveryStages;
      for (const stage of ['restart', 'recreate', 'upgrade', 'rollback']) {
        const outage = {
          stage,
          startedAt: new Date().toISOString(),
          endedAt: undefined as string | undefined,
        };
        if (stage === 'restart' || stage === 'recreate') outages.push(outage);
        queryPhase = `package-recovery:${stage}`;
        const recovered = eventSchema.parse(
          await command('recover', { stage }),
        );
        outage.endedAt = new Date().toISOString();
        queryPhase = 'investigation';
        const recoveryWindow = {
          from: Number(BigInt(session.initial.timestamp) / 1_000_000n) - 60000,
          to: Number(BigInt(recovered.timestamp) / 1_000_000n) + 1000,
        };
        recoveryStages.push({
          stage,
          event: recovered,
          retainedWindow: recoveryWindow,
        });
        const retainedMe = await page.request.get(`${session.baseURL}/api/me`);
        expect(retainedMe.status()).toBe(200);
        expect((await retainedMe.json()).id).toBe(evidence.authenticatedOwner);
        await savedSearch.openLiveTail();
        await expect(savedSearch.body(recovered.body)).toBeVisible();
        await expect(savedSearch.body(session.filtered.body)).toBeHidden();

        await savedSearch.openFixedWindow(recoveryWindow);
        await expect(savedSearch.body(session.initial.body)).toBeVisible();
        await expect(savedSearch.body(recovered.body)).toBeVisible();
        await expect(savedSearch.body(session.filtered.body)).toBeHidden();
        const retainedSearch = await page.request.get(
          `${session.baseURL}/api/saved-search`,
        );
        expect(retainedSearch.status()).toBe(200);
        const retainedSearches = z
          .array(
            z
              .object({ id: z.string(), where: z.string(), select: z.string() })
              .passthrough(),
          )
          .parse(await retainedSearch.json());
        expect(
          retainedSearches.find(value => value.id === copy.id),
        ).toMatchObject({
          id: copy.id,
          where: session.predicate,
          select: session.select,
        });
        await page.goto(`${session.baseURL}/dashboards/${dashboardId}`);
        await dashboard.waitForLoaded();
        await dashboard.useRollingWindow();
        await expect(
          dashboard.getDashboardHeading(dashboardName),
        ).toBeVisible();
        await expect(dashboard.body(recovered.body)).toBeVisible();
        await dashboard.useFixedWindow(recoveryWindow);
        await expect(dashboard.body(session.initial.body)).toBeVisible();
        await expect(dashboard.body(recovered.body)).toBeVisible();
        await expect(dashboard.body(session.filtered.body)).toBeHidden();
        await screenshot(`packaged-${stage}`);
        queryPhase = 'investigation';
      }
      evidence.packagedRecovery = recoveryStages;
    }

    const detectionContext = {
      page,
      fixture: { baseURL: session.baseURL },
      prepared: { from: '', to: '' },
    };
    const detection = new SecurityDetectionPage(detectionContext);
    const definition = {
      name: `Release alert ${session.run}`,
      predicate: `LogAttributes['proof.event_id'] LIKE 'ui-alert-%'`,
    };
    const alertEvidence: Record<string, unknown> = {};
    evidence.alert = alertEvidence;
    const detectionId = await detection.authorDisabledDraft(definition);
    evidence.detectionId = detectionId;
    const disabled = persistedSchema.parse(
      await command('evaluate', { id: detectionId }),
    );
    alertEvidence.disabled = disabled;
    expect(disabled.rule.interval).toBe('1m');
    expect(disabled.rule.enabled).toBe(false);
    expect(disabled.findings).toEqual([]);
    expect(disabled.executions).toEqual([]);
    expect(disabled.receipts).toEqual([]);
    const prepared = z
      .object({
        boundary: z.number(),
        from: z.string(),
        to: z.string(),
        events: z.array(eventSchema),
      })
      .parse(await command('prepare-trigger', {}));
    alertEvidence.prepared = prepared;
    detectionContext.prepared = prepared;
    // The very same trigger IDs must be visible in both user surfaces before evaluation.
    await savedSearch.openFixedWindow({
      from: prepared.boundary - 15 * 60000,
      to: prepared.boundary + 1000,
    });
    for (const event of prepared.events)
      await expect(savedSearch.body(event.body)).toBeVisible();
    await page.goto(`${session.baseURL}/dashboards/${dashboardId}`);
    await dashboard.waitForLoaded();
    await dashboard.useRollingWindow();
    for (const event of prepared.events)
      await expect(dashboard.body(event.body)).toBeVisible();
    await command('await-trigger', {});
    await detection.preview(detectionId);
    expect((await readDetection(detectionId)).receipts).toEqual([]);
    await detection.enable(detectionId);
    const breached = persistedSchema.parse(
      await command('evaluate', {
        id: detectionId,
        expectedBoundary: prepared.boundary,
      }),
    );
    alertEvidence.breached = breached;
    const assertTransition = (
      history: z.infer<typeof persistedSchema>,
      state: 'ALERT' | 'OK',
      count: number,
      boundary: number,
    ) => {
      expect(history.rule.enabled).toBe(true);
      expect(history.rule.state).toBe(state);
      expect(history.rule.query.sourceId).toBe(session.sourceId);
      const findings = history.findings.filter(
        finding =>
          finding.state === state &&
          finding.lastValues.some(
            value => Date.parse(value.startTime) === boundary - 60000,
          ),
      );
      expect(findings).toHaveLength(1);
      const finding = findings[0];
      expect(finding.fired).toBe(state === 'ALERT');
      expect(finding.ruleVersion).toBe(history.rule.version);
      expect(finding.lastValues).toEqual([
        { startTime: new Date(boundary - 60000).toISOString(), count },
      ]);
      const executions = history.executions.filter(
        execution => execution._id === finding.executionId,
      );
      expect(executions).toHaveLength(1);
      const execution = executions[0];
      expect(execution.status).toBe('completed');
      expect(Date.parse(execution.windowStart)).toBe(boundary);
      expect(execution.notifications).toHaveLength(1);
      const notification = execution.notifications[0];
      expect(notification).toMatchObject({
        group: '',
        state,
        targetId: session.webhookId,
        status: 'acknowledged',
      });
      const receipts = history.receipts.filter(
        receipt => receipt.key === notification.key,
      );
      expect(receipts).toHaveLength(1);
      const payload = z
        .object({
          state: z.string(),
          startTime: z.string(),
          endTime: z.string(),
          eventId: z.string(),
          body: z.string().min(1),
        })
        .parse(JSON.parse(receipts[0].body));
      expect(payload.state).toBe(state);
      expect(Number(payload.startTime)).toBe(boundary - 60000);
      expect(Number(payload.endTime)).toBe(boundary);
      return payload;
    };
    const trigger = assertTransition(breached, 'ALERT', 2, prepared.boundary);
    expect(breached.receipts).toHaveLength(1);
    const triggerRepeat = persistedSchema.parse(
      await command('evaluate', {
        id: detectionId,
        expectedBoundary: prepared.boundary,
      }),
    );
    alertEvidence.triggerRepeat = triggerRepeat;
    expect(triggerRepeat).toEqual(breached);
    await detection.showFindings(detectionId, 'ALERT');
    await detection.expectFinding('ALERT', 2);
    await screenshot('integrated-alert-trigger');
    if (session.packagedRecovery || session.singleNodeArtifact) {
      const beforeRestart = await readDetection(detectionId);
      alertEvidence.beforeRestart = beforeRestart;
      await restartOwnedPackagedApp(session.run, value => {
        evidence.alertRestartActuation = value;
      });
      const afterRestart = await readDetection(detectionId);
      alertEvidence.afterRestart = afterRestart;
      expect(afterRestart.rule).toMatchObject({
        _id: beforeRestart.rule._id,
        version: beforeRestart.rule.version,
        enabled: true,
        interval: beforeRestart.rule.interval,
        query: beforeRestart.rule.query,
        channel: beforeRestart.rule.channel,
        threshold: beforeRestart.rule.threshold,
        thresholdType: beforeRestart.rule.thresholdType,
      });
      for (const execution of beforeRestart.executions)
        expect(
          afterRestart.executions.find(value => value._id === execution._id),
        ).toEqual(execution);
      for (const finding of beforeRestart.findings)
        expect(
          afterRestart.findings.find(
            value => value.executionId === finding.executionId,
          ),
        ).toEqual(finding);
      for (const receipt of beforeRestart.receipts)
        expect(
          afterRestart.receipts.find(value => value.key === receipt.key),
        ).toEqual(receipt);
      const retainedOwner = await page.request.get(`${session.baseURL}/api/me`);
      expect(retainedOwner.status()).toBe(200);
      expect(identitySchema.parse(await retainedOwner.json()).id).toBe(
        ownerIdentity.id,
      );
      await detection.showFindings(
        detectionId,
        afterRestart.rule.state === 'OK' ? 'OK' : 'ALERT',
      );
      await detection.expectFinding('ALERT', 2);
      evidence.alertRestartRetained = true;
    }
    const recovered = persistedSchema.parse(
      await command('evaluate-next', { id: detectionId }),
    );
    alertEvidence.recovered = recovered;
    const recovery = assertTransition(
      recovered,
      'OK',
      0,
      prepared.boundary + 60000,
    );
    expect(recovered.receipts).toHaveLength(2);
    expect(recovery.eventId).toBe(trigger.eventId);
    expect(recovered.receipts[0].key).not.toBe(recovered.receipts[1].key);
    const recoveryRepeat = persistedSchema.parse(
      await command('evaluate', {
        id: detectionId,
        expectedBoundary: prepared.boundary + 60000,
      }),
    );
    alertEvidence.recoveryRepeat = recoveryRepeat;
    expect(recoveryRepeat).toEqual(recovered);
    await detection.showFindings(detectionId, 'OK');
    await detection.expectFinding('OK', 0);
    await detection.expectSentMessages(2);
    await screenshot('integrated-alert-recovery');
    await detection.reloadAuthoredDefinition(definition);
    detection.expectNoPageErrors();
    expect(pageErrors).toEqual([]);
    evidence.detectionId = detectionId;
    Object.assign(alertEvidence, {
      prepared,
      disabled,
      breached,
      recovered,
      repeatTriggerUnchanged: true,
      repeatRecoveryUnchanged: true,
      previewHadNoDelivery: true,
    });
    const pendingReadback = () =>
      [...pendingProxyRequests].map(request => ({
        ...capturePublicQuery(request),
        connectionId: request.headers()['x-hyperdx-connection-id'] ?? null,
        startedAt: requestStarts.get(request),
      }));
    evidence.pendingProxyRequestsBeforeBoundary = pendingReadback();
    try {
      await expect
        .poll(() => pendingProxyRequests.size, { timeout: 30000 })
        .toBe(0);
    } catch (error) {
      evidence.pendingProxyRequestsAtBoundaryFailure = pendingReadback();
      throw error;
    }
    readbackContext = await createAPIRequest.newContext({
      storageState: await context.storageState(),
      timeout: 30000,
    });
    expect(pendingProxyRequests.size).toBe(0);
    evidence.observationBoundary = {
      at: new Date().toISOString(),
      pendingProxyRequests: pendingProxyRequests.size,
    };
    closingFixture = true;
    await context.close();
    await settleObserverReads(responseBodies);
    const queryFailures = queries.filter(query => query.status >= 400);
    const queryReadbacks: Record<string, unknown>[] = [];
    Object.assign(evidence, {
      plannedRestartQueryFailures: queryFailures,
      queryReadbacks,
      outages,
      offlineScopes,
      navigationEvents,
      failedRequests,
    });
    const during = (
      at: string,
      scopes: { startedAt: string; endedAt?: string }[],
    ) =>
      scopes.some(
        scope =>
          scope.endedAt &&
          Date.parse(at) >= Date.parse(scope.startedAt) &&
          Date.parse(at) <= Date.parse(scope.endedAt),
      );
    const requiredFailures = [
      ...queryFailures,
      ...failedRequests.filter(value => !value.fixtureCleanup),
    ];
    evidence.latestFailureAccounting = {
      filter:
        'queries.status >= 400 plus failedRequests.fixtureCleanup === false after zero-pending context closure and observer drain',
      failureProbeIds: requiredFailures.map(value => value.probeId),
    };
    await replayEveryOwnedQuery(
      readbackContext!,
      session.baseURL,
      ownedConnectionIds,
      requiredFailures,
      queryReadbacks,
    );
    for (const failure of queryFailures) {
      expect(during(failure.receivedHeadersAt, outages)).toBe(true);
      expect(failure.status).toBe(502);
      expect(failure.body?.trim()).toBe('API proxy error');
      expect(failure.completedAt).toBeTruthy();
    }
    for (const failure of failedRequests.filter(
      value => !value.fixtureCleanup,
    )) {
      const intentionalDisconnect = during(failure.failedAt, offlineScopes);
      const plannedOutage = during(failure.failedAt, outages);
      const navigationAbort = isNavigationCancellation(
        failure,
        navigationEvents,
      );
      expect(
        intentionalDisconnect || plannedOutage || navigationAbort,
        `Unexpected no-response proxy transport failure: ${failure.error}`,
      ).toBe(true);
    }
    evidence.status = 'passed';
  } finally {
    closingFixture = true;
    await context.close();
    await settleObserverReads(responseBodies);
    await readbackContext?.dispose();
    Object.assign(evidence, {
      outages,
      offlineScopes,
      navigationEvents,
      failedRequests,
    });
    const directory = process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT;
    if (directory) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(
        join(directory, 'integrated-journey.json'),
        JSON.stringify({ ...evidence, pageErrors, queries }, null, 2) + '\n',
        { mode: 0o600 },
      );
    }
  }
});

// Read the actual mounted QueryClient; this observer never supplies or changes data.
async function packagedPages(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const element = document.querySelector(
      '[data-testid="search-results-table"]',
    );
    if (!element) return [];
    const key = Object.keys(element).find(name =>
      name.startsWith('__reactFiber$'),
    );
    // React's production fiber is used only to locate the owning provider.
    let fiber = key ? (element as any)[key] : undefined;
    while (fiber) {
      const client = fiber.memoizedProps?.client;
      if (client && typeof client.getQueryCache === 'function') {
        return client
          .getQueryCache()
          .getAll()
          .filter(
            (query: any) =>
              query.queryKey[0] === 'search' &&
              query.isActive() &&
              Array.isArray(query.state.data?.pages),
          )
          .map((query: any) => ({
            config: {
              source: query.queryKey[1]?.source,
              where: query.queryKey[1]?.where,
              whereLanguage: query.queryKey[1]?.whereLanguage,
              select: query.queryKey[1]?.select,
              dateRange: query.queryKey[1]?.dateRange?.map((date: Date) =>
                date.toISOString(),
              ),
            },
            pageParams: query.state.data.pageParams,
            pages: query.state.data.pages.map((p: any) => ({
              pageParam: p.pageParam,
              window: {
                ...p.window,
                startTime: p.window.startTime.toISOString(),
                endTime: p.window.endTime.toISOString(),
              },
              sql: p.chSql.sql,
              count: p.data.length,
              bodies: p.data.map((r: any) => r.Body),
            })),
            bodies: query.state.data.pages.flatMap((p: any) =>
              p.data.map((r: any) => r.Body),
            ),
          }));
      }
      fiber = fiber.return;
    }
    return [];
  });
}

test('packaged Live Tail evicts five-page history, reconnects from newest and reads every identified historical arrival', async ({
  browser,
  request,
}) => {
  const control = process.env.CLICKSEC_RELEASE_CONTROL_URL;
  expect(control).toBeTruthy();
  const command = async (path: string, body?: unknown) => {
    const response =
      body === undefined
        ? await request.get(`${control}/${path}`)
        : await request.post(`${control}/${path}`, {
            data: body,
            timeout: 90000,
          });
    expect(response.status()).toBe(200);
    return response.json();
  };
  const session = sessionSchema.parse(await command('session'));
  const context = await browser.newContext();
  const page = await context.newPage();
  const pendingProxyRequests = observePendingProxyRequests(page);
  let readbackContext: import('@playwright/test').APIRequestContext | undefined;

  const separator = session.cookie.indexOf('=');
  await context.addCookies([
    {
      name: session.cookie.slice(0, separator),
      value: session.cookie.slice(separator + 1),
      url: session.baseURL,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const search = new SecuritySearchPage(
    page,
    session.baseURL,
    session.savedSearchId,
  );
  const evidence: Record<string, unknown> = {
    run: session.run,
    sourceId: session.sourceId,
  };
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let reached!: (value: { sql: string; offset: number }) => void;
  const gate = new Promise<{ sql: string; offset: number }>(resolve => {
    reached = resolve;
  });
  let gated = false;
  let paginationPhase = false;
  let connectionId = '';
  let ownedConnectionIds: string[] = [];
  const responses: {
    generation: number;
    ordinal: number;
    offset: number;
    from: number;
    to: number;
    status: number;
    sql: string;
    queryId: string | null;
    connectionId: string | null;
    parameters: Record<string, string>;
    startedAt?: string;
    receivedHeadersAt: string;
    body?: string;
    bodySha256?: string;
    completedAt?: string;
    count?: number;
    bodies?: string[];
    error?: string;
    transportError?: string;
  }[] = [];
  const receiptReads: Promise<void>[] = [];
  const transportErrors: string[] = [];
  evidence.transportErrors = transportErrors;
  const olderRequests = new Map<string, number>();
  let generation = 0;
  let newestWindowEnd: number | undefined;
  const requestPages = new WeakMap<
    import('@playwright/test').Request,
    { generation: number; ordinal: number }
  >();
  const generationChanges: {
    at: string;
    previous: number;
    current: number;
    newestWindowEnd: number;
  }[] = [];
  evidence.generationChanges = generationChanges;
  const offlineScopes: { startedAt: string; endedAt?: string }[] = [];
  const navigationEvents: { at: string; path: string }[] = [];
  const failedRequests: {
    generation?: number;
    ordinal?: number;
    startedAt: string;
    failedAt: string;
    error: string;
    sql: string;
    connectionId: string | null;
    offline: boolean;
    fixtureCleanup: boolean;
    probeId: string;
    queryId: string | null;
    parameters: Record<string, string>;
  }[] = [];
  const queryReadbacks: Record<string, unknown>[] = [];
  const httpFailures: {
    probeId: string;
    sql: string;
    status: number;
    connectionId: string | null;
    parameters: Record<string, string>;
    queryId: string | null;
    receivedHeadersAt: string;
    completedAt?: string;
    body?: string;
  }[] = [];
  Object.assign(evidence, {
    offlineScopes,
    navigationEvents,
    failedRequests,
    queryReadbacks,
    httpFailures,
  });
  const publicParameters = (request: import('@playwright/test').Request) =>
    capturePublicQuery(request).parameters;
  let closingFixture = false;
  const requestStarts = new WeakMap<
    import('@playwright/test').Request,
    string
  >();
  page.on('request', request =>
    requestStarts.set(request, new Date().toISOString()),
  );
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame() && frame.url().startsWith(session.baseURL))
      navigationEvents.push({
        at: new Date().toISOString(),
        path: new URL(frame.url()).pathname,
      });
  });
  page.on('requestfailed', request => {
    if (new URL(request.url()).pathname !== '/api/clickhouse-proxy') return;
    const failure = {
      ...requestPages.get(request),
      startedAt: requestStarts.get(request) ?? '',
      failedAt: new Date().toISOString(),
      error: request.failure()?.errorText ?? 'Unknown transport failure',
      sql: capturePublicQuery(request).sql,
      queryId: capturePublicQuery(request).queryId,
      connectionId: request.headers()['x-hyperdx-connection-id'] ?? null,
      offline: false,
      fixtureCleanup: closingFixture,
      probeId: `supplemental-transport-${failedRequests.length + 1}`,
      parameters: publicParameters(request),
    };
    failedRequests.push(failure);
    receiptReads.push(
      page
        .evaluate(() => !navigator.onLine)
        .then(offline => {
          failure.offline = offline;
        })
        .catch(() => {}),
    );
  });
  const numericParameter = (url: URL, key: string) => {
    const value = url.searchParams.get(`param_${key}`);
    if (
      value == null ||
      !/^-?\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value))
    )
      throw new Error('Missing or invalid row-query parameter');
    return Number(value);
  };
  const cursorOf = (url: string, sql: string) => {
    const offset = /\bOFFSET\s+\{([A-Za-z0-9_]+):Int32\}/.exec(sql);
    const keys = [
      ...new Set(
        [
          ...sql.matchAll(
            /fromUnixTimestamp64Milli\(\{([A-Za-z0-9_]+):Int64\}\)/g,
          ),
        ].map(value => value[1]),
      ),
    ];
    if (!offset || keys.length !== 2)
      throw new Error('Missing packaged row cursor/window');
    const parsed = new URL(url);
    const cursor = {
      offset: numericParameter(parsed, offset[1]),
      from: numericParameter(parsed, keys[0]),
      to: numericParameter(parsed, keys[1]),
    };
    if (cursor.offset < 0 || cursor.from >= cursor.to)
      throw new Error('Invalid packaged row cursor/window');
    return cursor;
  };
  const isPagination = async (request: import('@playwright/test').Request) => {
    const sql = request.postData() ?? '';
    return (
      paginationPhase &&
      new URL(request.url()).pathname === '/api/clickhouse-proxy' &&
      /\bBody\b/.test(sql) &&
      /\bOFFSET\s+\{/.test(sql) &&
      !/\bEXPLAIN\b/.test(sql) &&
      sql.includes(session.run) &&
      sql.includes('ui-nonmatching-%') &&
      request.headers()['x-hyperdx-connection-id'] === connectionId
    );
  };
  const requestKey = (request: import('@playwright/test').Request) =>
    `${request.postData()}\n${new URL(request.url()).search}`;
  page.on('response', response => {
    const read = (async () => {
      if (
        new URL(response.url()).pathname === '/api/clickhouse-proxy' &&
        response.status() >= 400
      ) {
        const request = response.request();
        const failure: (typeof httpFailures)[number] = {
          probeId: `supplemental-http-${httpFailures.length + 1}`,
          sql: capturePublicQuery(request).sql,
          queryId: capturePublicQuery(request).queryId,
          status: response.status(),
          connectionId: request.headers()['x-hyperdx-connection-id'] ?? null,
          parameters: publicParameters(request),
          receivedHeadersAt: new Date().toISOString(),
        };
        httpFailures.push(failure);
        try {
          if (await finishObservedResponse(page, response))
            throw new Error('Incomplete proxy failure transport');
          failure.body = await response.text();
          failure.completedAt = new Date().toISOString();
        } catch {
          failure.body = '<response canceled before body read>';
        }
      }
      if (!(await isPagination(response.request()))) return;
      const captured = capturePublicQuery(response.request());
      const sql = captured.sql;
      const receipt = {
        ...captured,
        connectionId:
          response.request().headers()['x-hyperdx-connection-id'] ?? null,
        startedAt: requestStarts.get(response.request()),
        receivedHeadersAt: new Date().toISOString(),
        ...requestPages.get(response.request())!,
        ...cursorOf(response.url(), sql),
        status: response.status(),
        sql,
      } as (typeof responses)[number];
      responses.push(receipt);
      try {
        const failure = await finishObservedResponse(page, response);
        if (failure) throw new Error('Row transport did not finish');
        if (response.status() !== 200) throw new Error('Row transport refused');
        const body = await response.text();
        receipt.body = body;
        receipt.bodySha256 = createHash('sha256').update(body).digest('hex');
        const lines = body
          .trim()
          .split('\n')
          .map(line => JSON.parse(line));
        const names = z.array(z.string()).parse(lines[0]);
        z.array(z.string()).parse(lines[1]);
        const bodyIndex = names.indexOf('Body');
        if (bodyIndex < 0)
          throw new Error('Missing Body in completed row transport');
        const rows = lines.slice(2).map(row => z.array(z.unknown()).parse(row));
        receipt.bodies = rows.map(row => z.string().parse(row[bodyIndex]));
        if (
          receipt.bodies.some(
            body =>
              !body.startsWith(`${session.run}:ui-`) ||
              body.includes(':ui-nonmatching-'),
          )
        )
          throw new Error('Unexpected completed row predicate');
        receipt.count = rows.length;
        receipt.completedAt = new Date().toISOString();
      } catch {
        receipt.error = 'Completed row transport/body validation failed';
        receipt.transportError = response.request().failure()?.errorText;
      }
    })().catch(() => {
      transportErrors.push('Packaged row binding/cursor decode failed');
    });
    receiptReads.push(read);
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (
      url.origin !== session.baseURL &&
      !['data:', 'blob:'].includes(url.protocol)
    )
      return route.abort();
    const sql = route.request().postData() ?? '';
    const pagination = await isPagination(route.request());
    if (pagination && !gated) {
      const cursor = cursorOf(url.href, sql);
      // Live startup can replace its initial range. Six requests across two
      // query keys do not establish eviction in either owning cache.
      if (
        cursor.offset === 0 &&
        cursor.to - cursor.from === 60000 &&
        cursor.to !== newestWindowEnd
      ) {
        const previous = generation;
        generation++;
        newestWindowEnd = cursor.to;
        olderRequests.clear();
        generationChanges.push({
          at: new Date().toISOString(),
          previous,
          current: generation,
          newestWindowEnd,
        });
      }
    }
    if (pagination && !olderRequests.has(requestKey(route.request())))
      olderRequests.set(requestKey(route.request()), olderRequests.size + 1);
    if (pagination)
      requestPages.set(route.request(), {
        generation,
        ordinal: olderRequests.get(requestKey(route.request()))!,
      });
    if (!gated && pagination && olderRequests.size === 7) {
      gated = true;
      reached({ sql, offset: cursorOf(url.href, sql).offset });
      await held;
    }
    try {
      await route.continue();
    } catch (error) {
      if (!page.isClosed() && (await page.evaluate(() => navigator.onLine)))
        throw error;
    }
  });
  try {
    const sources = await page.request.get(`${session.baseURL}/api/sources`);
    expect(sources.status()).toBe(200);
    connectionId =
      z
        .array(z.object({ id: z.string(), connection: z.string() }))
        .parse(await sources.json())
        .find(source => source.id === session.sourceId)?.connection ?? '';
    expect(connectionId).toBeTruthy();
    evidence.connectionId = connectionId;
    const ownership = await readConnectionOwnership(
      page.request,
      session.baseURL,
      connectionId,
    );
    ownedConnectionIds = ownership.ids;
    evidence.connectionOwnership = ownership;
    // Narrow the normal page-size setting; preserve every expected ID and physical row.
    const setting = await page.request.patch(
      `${session.baseURL}/api/team/clickhouse-settings`,
      { data: { searchRowLimit: 10 } },
    );
    expect(setting.status()).toBe(200);
    expect(await setting.json()).toEqual({ searchRowLimit: 10 });
    await search.openFixedWindow({
      from: Number(BigInt(session.initial.timestamp) / 1_000_000n) - 1000,
      to: Number(BigInt(session.initial.timestamp) / 1_000_000n) + 1000,
    });
    await expect(search.body(session.initial.body)).toBeVisible();
    await search.body(session.initial.body).click();
    await expect
      .poll(() => new URL(page.url()).searchParams.get('rowWhere'))
      .toBeTruthy();
    const rowWhere = new URL(page.url()).searchParams.get('rowWhere')!;
    evidence.rowWhere = rowWhere;
    const events = [];
    for (let start = 0; start < 61; start += 4) {
      events.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(4, 61 - start) }, (_, i) =>
            command('produce', { id: `ui-page-${start + i}` }).then(value =>
              eventSchema.parse(value),
            ),
          ),
        )),
      );
    }
    const matching = eventSchema.parse(
      await command('prepare-event', { id: 'ui-page-disconnected' }),
    );
    const excluded = eventSchema.parse(
      await command('prepare-event', { id: 'ui-nonmatching-disconnected' }),
    );
    Object.assign(evidence, { events, matching, excluded });
    const predicate = `(${session.predicate}) AND LogAttributes['proof.event_id'] NOT LIKE 'ui-nonmatching-%'`;
    // Offset pages require specified ordering for timestamp ties. Keep the
    // original newest-first tuple and use the fixture's event identity second.
    const paginationOrderBy =
      "(toStartOfFiveMinutes(Timestamp), Timestamp) DESC, LogAttributes['proof.event_id'] DESC";
    evidence.paginationOrderBy = paginationOrderBy;
    const params = new URLSearchParams({
      orderBy: encodeURIComponent(paginationOrderBy),
      isLive: 'true',
      refreshFrequency: '10000',
      liveInterval: '3600000',
      rowWhere,
      source: session.sourceId,
      select: encodeURIComponent(session.select),
      whereLanguage: 'sql',
      where: encodeURIComponent(predicate),
    });
    paginationPhase = true;
    await page.goto(
      `${session.baseURL}/search/${session.savedSearchId}?${params}`,
    );
    const queued = await Promise.race([
      gate,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('No seventh packaged pagination request')),
          45000,
        ),
      ),
    ]);
    evidence.queued = queued;
    await Promise.all(receiptReads);
    const completed = responses
      .filter(
        receipt => receipt.generation === generation && receipt.completedAt,
      )
      .sort((a, b) => a.ordinal - b.ordinal);
    evidence.completedBeforeGate = completed;
    expect(completed.map(receipt => receipt.ordinal)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect(transportErrors).toEqual([]);
    const retiredCancellation = (receipt: (typeof responses)[number]) =>
      receipt.generation < generation &&
      receipt.transportError === 'net::ERR_ABORTED' &&
      failedRequests.some(
        failure =>
          failure.generation === receipt.generation &&
          failure.ordinal === receipt.ordinal &&
          failure.error === 'net::ERR_ABORTED' &&
          generationChanges.some(
            change =>
              change.previous === failure.generation &&
              Date.parse(change.at) >= Date.parse(failure.startedAt) &&
              Math.abs(Date.parse(change.at) - Date.parse(failure.failedAt)) <=
                1000,
          ),
      );
    expect(
      responses.every(
        receipt => !receipt.error || retiredCancellation(receipt),
      ),
    ).toBe(true);
    const evicted = await packagedPages(page);
    for (const receipt of completed)
      expect(receipt.sql).toContain(paginationOrderBy);
    evidence.evicted = evicted;
    expect(evicted).toHaveLength(1);
    expect(evicted[0].config).toMatchObject({
      source: session.sourceId,
      where: predicate,
      whereLanguage: 'sql',
    });
    expect(evicted[0].pageParams).toHaveLength(5);
    expect(Date.parse(evicted[0].config.dateRange[1])).toBe(newestWindowEnd);
    expect(
      evicted[0].pages.map((p: any) => ({
        offset: p.pageParam.offset,
        from: Date.parse(p.window.startTime),
        to: Date.parse(p.window.endTime),
        count: p.count,
      })),
    ).toEqual(
      completed
        .slice(1)
        .map(({ offset, from, to, count }) => ({ offset, from, to, count })),
    );
    for (let i = 0; i < evicted[0].pages.length; i++) {
      const current = evicted[0].pages[i];
      expect(current.pageParam.windowIndex).toBe(current.window.windowIndex);
      expect(completed[i + 1].sql).toContain(current.sql.trim());
      if (i > 0) {
        const previous = evicted[0].pages[i - 1];
        if (previous.count > 0) {
          expect(current.pageParam).toEqual({
            windowIndex: previous.pageParam.windowIndex,
            offset: previous.pageParam.offset + previous.count,
          });
          expect(current.window).toEqual(previous.window);
        } else {
          expect(current.pageParam).toEqual({
            windowIndex: previous.pageParam.windowIndex + 1,
            offset: 0,
          });
          expect(current.window.endTime).toBe(previous.window.startTime);
          expect(Date.parse(current.window.startTime)).toBeLessThan(
            Date.parse(previous.window.startTime),
          );
        }
      }
    }
    await expect(
      page.getByRole('button', { name: 'Close', exact: true }),
    ).toBeVisible();

    expect(evicted[0].pageParams[0]).not.toEqual({
      windowIndex: 0,
      offset: 0,
    });
    expect(evicted[0].bodies).not.toContain(events[events.length - 1].body);
    expect(olderRequests.size).toBe(7);
    expect(
      responses.filter(value => value.status === 200).length,
    ).toBeGreaterThan(5);
    const offlineScope = {
      startedAt: new Date().toISOString(),
    } as (typeof offlineScopes)[number];
    offlineScopes.push(offlineScope);
    await search.setOffline(true);
    const offlineAt = new Date().toISOString();
    evidence.offlineAt = offlineAt;
    const delivered = eventSchema.parse(
      await command('deliver-event', { id: matching.id }),
    );
    evidence.deliveredMatching = delivered;
    const nonmatching = eventSchema.parse(
      await command('deliver-event', { id: excluded.id }),
    );
    evidence.deliveredNonmatching = nonmatching;
    expect(delivered).toMatchObject(matching);
    expect(nonmatching).toMatchObject(excluded);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page).toHaveURL(url => !url.searchParams.has('rowWhere'));
    release();
    await search.reconnectAndWaitForRows();
    offlineScope.endedAt = new Date().toISOString();
    let recovered: Awaited<ReturnType<typeof packagedPages>> = [];
    const previousEnd = Date.parse(evicted[0].config.dateRange[1]);
    await expect
      .poll(async () => {
        const current = await packagedPages(page);
        evidence.recoveryObservations = current;
        const query = current[0];
        const newest =
          current.length === 1 &&
          query.config.source === session.sourceId &&
          query.config.where === predicate &&
          query.config.whereLanguage === 'sql' &&
          Date.parse(query.config.dateRange[1]) > previousEnd &&
          query.pageParams[0]?.windowIndex === 0 &&
          query.pageParams[0]?.offset === 0 &&
          query.bodies.includes(delivered.body);
        if (newest) recovered = current;
        return newest;
      })
      .toBe(true);
    evidence.recovered = recovered;
    await expect(search.body(delivered.body)).toBeVisible();
    await expect(search.body(nonmatching.body)).toBeHidden();
    evidence.recovered = recovered;
    expect(recovered).toHaveLength(1);
    expect(recovered[0].config).toMatchObject({
      source: session.sourceId,
      where: predicate,
      whereLanguage: 'sql',
    });
    expect(recovered[0].pageParams[0]).toEqual({ windowIndex: 0, offset: 0 });
    expect(recovered[0].bodies).toContain(delivered.body);
    await search.pauseByExpanding(delivered.body);
    let historical = await packagedPages(page);
    const historySnapshots = [historical];
    evidence.historySnapshots = historySnapshots;
    for (
      let pageNumber = 0;
      pageNumber < 15 && !historical[0]?.bodies.includes(session.initial.body);
      pageNumber++
    ) {
      await search.rows.evaluate(element => {
        element.scrollTop = element.scrollHeight;
      });
      await page.waitForTimeout(500);
      historical = await packagedPages(page);
      historySnapshots.push(historical);
    }
    evidence.historical = historical;
    await expect
      .poll(async () => (await packagedPages(page))[0]?.bodies ?? [])
      .toEqual(
        expect.arrayContaining([
          session.initial.body,
          delivered.body,
          ...events.map(value => value.body),
        ]),
      );
    historical = await packagedPages(page);
    evidence.historical = historical;
    expect(historical[0].bodies).not.toContain(nonmatching.body);
    await expect
      .poll(() => pendingProxyRequests.size, { timeout: 30000 })
      .toBe(0);
    evidence.observedPagesAtBoundary = await packagedPages(page);
    readbackContext = await createAPIRequest.newContext({
      storageState: await context.storageState(),
      timeout: 30000,
    });
    expect(pendingProxyRequests.size).toBe(0);
    evidence.observationBoundary = {
      at: new Date().toISOString(),
      pendingProxyRequests: pendingProxyRequests.size,
    };
    closingFixture = true;
    await context.close();
    await settleObserverReads(receiptReads);
    const requiredFailures = [
      ...httpFailures,
      ...failedRequests.filter(value => !value.fixtureCleanup),
    ];
    evidence.latestFailureAccounting = {
      filter:
        'httpFailures plus failedRequests.fixtureCleanup === false after zero-pending context closure and observer drain',
      failureProbeIds: requiredFailures.map(value => value.probeId),
    };
    await replayEveryOwnedQuery(
      readbackContext!,
      session.baseURL,
      ownedConnectionIds,
      requiredFailures,
      queryReadbacks,
    );
    expect(transportErrors).toEqual([]);
    expect(
      httpFailures,
      'No proxy HTTP failure is planned during supplemental pagination',
    ).toEqual([]);
    expect(
      responses.filter(
        response =>
          response.status >= 400 ||
          (response.error && !retiredCancellation(response)),
      ),
    ).toEqual([]);
    for (const failure of failedRequests.filter(
      value => !value.fixtureCleanup,
    )) {
      const intentionalDisconnect =
        failure.offline &&
        offlineScopes.some(
          scope =>
            scope.endedAt &&
            Date.parse(failure.failedAt) >= Date.parse(scope.startedAt) &&
            Date.parse(failure.failedAt) <= Date.parse(scope.endedAt),
        );
      const navigationAbort = isNavigationCancellation(
        failure,
        navigationEvents,
      );
      const generationAbort =
        failure.error === 'net::ERR_ABORTED' &&
        failure.generation != null &&
        failure.generation < generation &&
        generationChanges.some(
          change =>
            change.previous === failure.generation &&
            Date.parse(change.at) >= Date.parse(failure.startedAt) &&
            Math.abs(Date.parse(change.at) - Date.parse(failure.failedAt)) <=
              1000,
        );
      expect(
        intentionalDisconnect || navigationAbort || generationAbort,
        `Unexpected supplemental no-response proxy failure: ${failure.error}`,
      ).toBe(true);
    }
    evidence.status = 'passed';
    Object.assign(evidence, {
      predicate,
      pageSize: 10,
      queued,
      evicted,
      offlineAt,
      matching: delivered,
      nonmatching,
      events,
      recovered,
      historical,
      responses,
      transportBoundary:
        'Older browser request held before upstream send; server-side cancellation is not proved by this gate',
    });
  } finally {
    release();
    const finalPages = page.isClosed()
      ? (evidence.observedPagesAtBoundary ?? [])
      : await packagedPages(page).catch(() => []);
    const finalURL = page.url();
    closingFixture = true;
    await context.close();
    await settleObserverReads(receiptReads);
    await readbackContext?.dispose();
    Object.assign(evidence, {
      responses,
      paginationRequests: olderRequests.size,
      finalPages,
      finalURL,
    });
    const directory = process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT;
    if (directory)
      await writeFile(
        join(directory, 'packaged-pagination.json'),
        JSON.stringify(evidence, null, 2) + '\n',
        { mode: 0o600 },
      );
  }
});
