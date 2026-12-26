import { createHash, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

import { seedPackagedViewer } from './packagedTenantControl';
import { SecurityDashboardPage } from './SecurityDashboardPage';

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

// Observe the production provider and its actual observers; never write cache,
// replace transport, call hooks, or invoke a query through this observer.
async function sharedQueries(
  page: import('@playwright/test').Page,
  source: string,
) {
  return page.evaluate(sourceId => {
    const element = document.querySelector('[data-testid^="dashboard-tile-"]');
    if (!element) return [];
    const key = Object.keys(element).find(name =>
      name.startsWith('__reactFiber$'),
    );
    let fiber = key ? (element as any)[key] : undefined;
    while (fiber) {
      const client = fiber.memoizedProps?.client;
      if (client && typeof client.getQueryCache === 'function') {
        return client
          .getQueryCache()
          .getAll()
          .filter(
            (q: any) =>
              q.queryKey[1]?.source === sourceId &&
              q.getObserversCount() > 0 &&
              Array.isArray(q.state.data?.pages),
          )
          .map((q: any) => ({
            hash: q.queryHash,
            config: q.queryKey[1],
            observers: q.getObserversCount(),
            enabledObservers: q.observers.filter(
              (o: any) => o.options.enabled !== false,
            ).length,
            status: q.state.status,
            fetchStatus: q.state.fetchStatus,
            error: q.state.error
              ? { message: q.state.error.message, status: q.state.error.status }
              : null,
            hasNextPage: q.observers[0]?.getCurrentResult().hasNextPage,
            pageParams: q.state.data.pageParams,
            pages: q.state.data.pages.map((p: any) => ({
              pageParam: p.pageParam,
              window: p.window,
              meta: p.meta,
              sql: p.chSql,
              rows: p.data,
            })),
          }));
      }
      fiber = fiber.return;
    }
    return [];
  }, source);
}

function physicalCounts(ids: string[]) {
  return Object.fromEntries(
    [...new Set(ids)]
      .sort()
      .map(id => [id, ids.filter(value => value === id).length]),
  );
}

test('packaged failed refetch accounts for unread physical rows and transfers one shared dashboard query between owners', async ({
  browser,
  request,
}, testInfo) => {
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
  const session = await command('session');
  const context = await browser.newContext();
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
  const page = await context.newPage();
  const dashboard = new SecurityDashboardPage(
    page,
    session.baseURL,
    session.run,
  );
  const queries: Record<string, any>[] = [],
    failures: Record<string, any>[] = [],
    reads: Promise<void>[] = [];
  const snapshots: Record<string, any> = {};
  const pageErrors: string[] = [];
  const boundaries: Record<string, any>[] = [];
  const evidence: Record<string, any> = {
    status: 'outcome-unknown',
    run: session.run,
    sourceId: session.sourceId,
    queries,
    failures,
    snapshots,
    boundaries,
    pageErrors,
    contract:
      'Offset recovery revisits previously read events. Every unread physical occurrence must be recoverable; no identity cursor or exactly-once delivery is claimed.',
  };
  let phase = 'seed',
    closing = false,
    storageDown = false;
  const pending = new Set<import('@playwright/test').Request>();
  const receipts = new WeakMap<
    import('@playwright/test').Request,
    Record<string, any>
  >();
  const starts = new WeakMap<import('@playwright/test').Request, string>();
  const isProxy = (req: import('@playwright/test').Request) =>
    new URL(req.url()).pathname === '/api/clickhouse-proxy';
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', req => {
    if (!isProxy(req)) return;
    pending.add(req);
    starts.set(req, new Date().toISOString());
    const captured = capturePublicQuery(req);
    const receipt = {
      ...captured,
      connectionId: req.headers()['x-hyperdx-connection-id'] ?? null,
      startedAt: starts.get(req),
      phase,
      endpoint: '/api/clickhouse-proxy',
    };
    queries.push(receipt);
    receipts.set(req, receipt);
  });
  page.on('requestfinished', req => pending.delete(req));
  page.on('requestfailed', req => {
    pending.delete(req);
    if (!isProxy(req)) return;
    const receipt = receipts.get(req)!;
    Object.assign(receipt, {
      failedAt: new Date().toISOString(),
      transportError: req.failure()?.errorText,
      failurePhase: phase,
      fixtureCleanup: closing,
    });
    failures.push(receipt);
  });
  page.on('response', response => {
    if (!isProxy(response.request())) return;
    reads.push(
      (async () => {
        const receipt = receipts.get(response.request())!;
        receipt.status = response.status();
        receipt.receivedHeadersAt = new Date().toISOString();
        const failure = await finishObservedResponse(page, response);
        if (failure) {
          receipt.bodyUnavailable = String(failure);
          return;
        }
        receipt.body = await response.text();
        receipt.bodySha256 = createHash('sha256')
          .update(receipt.body)
          .digest('hex');
        receipt.completedAt = new Date().toISOString();
        if (receipt.status >= 400) failures.push(receipt);
        if (
          /\bFORMAT JSONCompactEachRowWithNamesAndTypes\s*$/.test(
            receipt.sql,
          ) &&
          receipt.status === 200
        ) {
          const lines = receipt.body
            .trim()
            .split('\n')
            .map((line: string) => JSON.parse(line));
          receipt.columns = lines[0];
          receipt.rows = lines
            .slice(2)
            .map((row: any[]) =>
              Object.fromEntries(
                lines[0].map((name: string, i: number) => [name, row[i]]),
              ),
            );
        }
      })(),
    );
  });
  const observe = () => sharedQueries(page, session.sourceId);
  const settled = async (owners = 2) => {
    await expect
      .poll(async () => {
        const current = await observe();
        return (
          current.length === 1 &&
          current[0].observers === owners &&
          current[0].fetchStatus === 'idle'
        );
      })
      .toBe(true);
    return (await observe())[0];
  };
  const idsOf = (query: any) =>
    query.pages.flatMap((p: any) => p.rows.map((row: any) => row.event_id));
  const rowReceipts = (values = queries) =>
    values.filter(q => q.rows && q.rows.some((r: any) => r.event_id));
  try {
    const sourcesResponse = await page.request.get(
      `${session.baseURL}/api/sources`,
    );
    expect(sourcesResponse.status()).toBe(200);
    const source = (await sourcesResponse.json()).find(
      (s: any) => s.id === session.sourceId,
    );
    expect(source.connection).toBeTruthy();
    evidence.connectionId = source.connection;
    const now = Date.now();
    const fixedRange = { from: now - 15 * 60000, to: now + 10 * 60000 };
    const events = await Promise.all(
      Array.from({ length: 31 }, (_, i) =>
        command('produce', {
          id: `ui-accounting-${String(i).padStart(2, '0')}`,
          timestamp: String(
            BigInt(now - 60000 + i * 1000) * 1000000n + BigInt(i),
          ),
        }),
      ),
    );
    const duplicate = events[4];
    const duplicateReceipt = await command('redeliver-event', {
      id: duplicate.id,
    });
    expect(duplicateReceipt.physicalCopies).toBe(2);
    const predicate = `LogAttributes['proof.run']='${session.run}' AND Body LIKE '%accounting%' AND Body NOT LIKE '%ui-nonmatching-%'`;
    const select = [
      { valueExpression: 'Timestamp', aggFn: 'none' },
      {
        valueExpression: "LogAttributes['proof.event_id']",
        aggFn: 'none',
        alias: 'event_id',
      },
      { valueExpression: 'Body', aggFn: 'none' },
      { valueExpression: 'sleep(2)', aggFn: 'none', alias: 'recovery_delay' },
    ];
    const config = {
      name: 'Shared query accounting',
      source: session.sourceId,
      displayType: 'table',
      select,
      where: predicate,
      whereLanguage: 'sql',
      orderBy: 'Timestamp DESC, event_id DESC',
      limit: { limit: 5 },
    };
    const tiles = ['accounting-a', 'accounting-b'].map((id, i) => ({
      id,
      x: i * 6,
      y: 0,
      w: 6,
      h: 4,
      config,
    }));
    const created = await page.request.post(
      `${session.baseURL}/api/dashboards`,
      { data: { name: 'Packaged query accounting', tags: [], tiles } },
    );
    expect(created.status()).toBe(200);
    const saved = await created.json();
    evidence.dashboardId = saved.id;
    await page.goto(
      `${session.baseURL}/dashboards/${saved.id}?from=${fixedRange.from}&to=${fixedRange.to}&whereLanguage=lucene`,
    );
    await expect(dashboard.getTiles()).toHaveCount(2);
    const before = await settled();
    snapshots.before = before;
    expect(before.enabledObservers).toBe(2);
    expect(before.config).toMatchObject({
      source: session.sourceId,
      where: predicate,
      whereLanguage: 'sql',
      select,
    });
    const originalPhysical = [...events.map(e => e.id), duplicate.id];
    const alreadyRead = idsOf(before);
    Object.assign(evidence, {
      events,
      duplicate,
      duplicateReceipt,
      fixedRange,
      originalPhysical: physicalCounts(originalPhysical),
      alreadyRead: physicalCounts(alreadyRead),
      predicate,
      select,
    });
    const unread = [...originalPhysical];
    for (const id of alreadyRead) {
      const index = unread.indexOf(id);
      expect(index).toBeGreaterThanOrEqual(0);
      unread.splice(index, 1);
    }
    expect(unread.length).toBeGreaterThan(0);
    evidence.expectedUnread = physicalCounts(unread);
    phase = 'offline-ingestion';
    await context.setOffline(true);
    const matching = await command('produce', { id: 'ui-accounting-fresh' });
    const nonmatching = await command('produce', {
      id: 'ui-nonmatching-accounting',
    });
    const outside = await command('produce', {
      id: 'ui-accounting-outside',
      timestamp: String(BigInt(fixedRange.to + 10000) * 1000000n),
    });
    Object.assign(evidence, { matching, nonmatching, outside });
    expect(BigInt(matching.timestamp)).toBeGreaterThan(
      BigInt(fixedRange.from) * 1000000n,
    );
    expect(BigInt(matching.timestamp)).toBeLessThan(
      BigInt(fixedRange.to) * 1000000n,
    );
    expect(BigInt(nonmatching.timestamp)).toBeLessThan(
      BigInt(fixedRange.to) * 1000000n,
    );
    expect(BigInt(outside.timestamp)).toBeGreaterThan(
      BigInt(fixedRange.to) * 1000000n,
    );
    await command('query-outage', { down: true });
    storageDown = true;
    phase = 'failed-refetch';
    boundaries.push({ phase, at: new Date().toISOString() });
    await context.setOffline(false);
    await expect.poll(async () => (await observe())[0]?.status).toBe('error');
    const failed = await settled();
    snapshots.failed = failed;
    expect(failed.pages).toEqual(before.pages);
    expect(failed.pageParams).toEqual(before.pageParams);
    expect(failed.hash).toBe(before.hash);
    const failedStart = queries.length;
    phase = 'failed-retry';
    boundaries.push({ phase, at: new Date().toISOString() });
    await context.setOffline(true);
    await context.setOffline(false);
    await expect.poll(() => queries.length).toBeGreaterThan(failedStart);
    const retry = await settled();
    snapshots.failedRetry = retry;
    expect(retry.status).toBe('error');
    expect(retry.pages).toEqual(before.pages);
    expect(retry.pageParams).toEqual(before.pageParams);
    await command('query-outage', { down: false });
    storageDown = false;
    phase = 'recovery';
    boundaries.push({ phase, at: new Date().toISOString() });
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(async () =>
        idsOf((await observe())[0] ?? { pages: [] }).includes(matching.id),
      )
      .toBe(true);
    const recovered = await settled();
    snapshots.recovered = recovered;
    expect(recovered.hash).toBe(before.hash);
    expect(recovered.pageParams[0]).toEqual({ windowIndex: 0, offset: 0 });
    expect(recovered.config).toEqual(before.config);
    phase = 'unread-pagination';
    snapshots.pagination = [];
    while ((await settled()).hasNextPage) {
      const current = (await observe())[0];
      snapshots.pagination.push(current);
      const count = current.pages.length;
      await dashboard
        .getTile(0)
        .locator('.overflow-auto')
        .evaluate(async el => {
          // An empty window keeps the same row height. Move the real bottom
          // sentinel out of view before scrolling back so its observer fires.
          el.scrollTop = 0;
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          el.scrollTop = el.scrollHeight;
        });
      await expect
        .poll(
          async () => {
            const next = (await observe())[0];
            return next.pages.length > count || !next.hasNextPage;
          },
          { timeout: 30000 },
        )
        .toBe(true);
    }
    const complete = await settled();
    snapshots.complete = complete;
    const recoveredPhysical = idsOf(complete);
    expect(physicalCounts(recoveredPhysical)).toEqual(
      physicalCounts([...originalPhysical, matching.id]),
    );
    expect(
      physicalCounts(
        recoveredPhysical.filter((id: string) => unread.includes(id)),
      ),
    ).toEqual(physicalCounts(unread));
    expect(recoveredPhysical).not.toContain(nonmatching.id);
    expect(recoveredPhysical).not.toContain(outside.id);
    evidence.revisitedEvents = physicalCounts(
      recoveredPhysical.filter((id: string) => alreadyRead.includes(id)),
    );
    evidence.observedUnread = physicalCounts(
      recoveredPhysical.filter((id: string) => unread.includes(id)),
    );
    for (const p of complete.pages)
      expect(p.meta.map((c: any) => c.name)).toEqual([
        'Timestamp',
        'event_id',
        'Body',
        'recovery_delay',
      ]);

    phase = 'transfer-in-flight';
    boundaries.push({ phase, at: new Date().toISOString() });
    const transferStarts = queries.length;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(
        () =>
          queries
            .slice(transferStarts)
            .filter(q => q.sql.includes('recovery_delay')).length,
      )
      .toBe(1);
    await dashboard.deleteTile(0);
    await expect(dashboard.getTiles()).toHaveCount(1);
    const transferring = (await observe())[0];
    const pendingTransfer = [...pending]
      .map(req => receipts.get(req)!)
      .filter(
        q =>
          q.phase === 'transfer-in-flight' && q.sql.includes('recovery_delay'),
      );
    snapshots.transferring = {
      ...transferring,
      observedAt: new Date().toISOString(),
      pendingQueryIds: pendingTransfer.map(q => q.queryId),
    };
    expect(transferring.hash).toBe(complete.hash);
    expect(transferring.observers).toBe(1);
    expect(transferring.fetchStatus).toBe('fetching');
    expect(pendingTransfer.length).toBeGreaterThan(0);
    const transferred = await settled(1);
    snapshots.transferred = transferred;
    expect(transferred.hash).toBe(complete.hash);
    expect(transferred.config).toEqual(complete.config);
    await Promise.all(reads);
    const transferRows = rowReceipts(queries.slice(transferStarts));
    expect(transferRows.filter(q => q.transportError)).toEqual([]);
    expect(
      transferRows.filter(
        q =>
          /OFFSET\s+\{/.test(q.sql) &&
          q.parameters[`param_${/OFFSET\s+\{([^:]+):/.exec(q.sql)![1]}`] ===
            '0',
      ).length,
    ).toBe(1);

    // The real dashboard Live control creates a new range/revision, observed
    // separately from same-key owner transfer.
    phase = 'dashboard-live';
    await dashboard.enableLive();
    await expect
      .poll(async () => (await observe())[0]?.hash, { timeout: 90000 })
      .not.toBe(transferred.hash);
    const live = await settled(1);
    snapshots.live = live;
    expect(live.config.where).toBe(predicate);
    expect(live.config.select).toEqual(select);
    expect(Date.parse(live.config.dateRange[1])).not.toBe(
      Date.parse(transferred.config.dateRange[1]),
    );
    await dashboard.live.click();

    phase = 'revision-change';
    boundaries.push({ phase, at: new Date().toISOString() });
    await dashboard.editTile(0);
    await expect(dashboard.editor).toBeVisible();
    const aliases = dashboard.editor.getByTestId('series-alias-input');
    await expect(aliases).toHaveCount(4);
    await aliases.nth(3).fill('revision_delay');
    await dashboard.chartEditor.nameInput.click();
    const revisionStart = queries.length;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(() =>
        queries
          .slice(revisionStart)
          .some(q => q.sql.includes('recovery_delay')),
      )
      .toBe(true);
    await dashboard.saveEventTile();
    await expect
      .poll(async () => (await observe())[0]?.config.select?.[3]?.alias)
      .toBe('revision_delay');
    const revisedColumns = await settled(1);
    snapshots.revisedColumns = revisedColumns;
    expect(revisedColumns.config.where).toBe(predicate);
    expect(revisedColumns.config.dateRange).toEqual(live.config.dateRange);
    // Table columns use its real series controls. A dashboard filter supplies
    // the predicate revision while preserving the tile's original predicate.
    const revisionFilter = `Body:"${matching.body}"`;
    evidence.revisionFilter = revisionFilter;
    const filterStart = queries.length;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(() =>
        queries.slice(filterStart).some(q => q.sql.includes('revision_delay')),
      )
      .toBe(true);
    await dashboard.setGlobalFilter(revisionFilter);
    await expect
      .poll(async () =>
        (await observe())[0]?.config.filters?.some(
          (f: any) => f.type === 'lucene' && f.condition === revisionFilter,
        ),
      )
      .toBe(true);
    const revised = await settled(1);
    snapshots.revised = revised;
    expect(revised.hash).not.toBe(live.hash);
    expect(revised.hash).not.toBe(revisedColumns.hash);
    expect(revised.config.where).toBe(predicate);
    evidence.filterRevisionRange = {
      before: revisedColumns.config.dateRange,
      after: revised.config.dateRange,
      action: 'Dashboard global filter submits its displayed time input too.',
    };
    expect(BigInt(matching.timestamp)).toBeGreaterThanOrEqual(
      BigInt(Date.parse(revised.config.dateRange[0])) * 1000000n,
    );
    expect(BigInt(matching.timestamp)).toBeLessThanOrEqual(
      BigInt(Date.parse(revised.config.dateRange[1])) * 1000000n,
    );
    expect(revised.config.select).toEqual(revisedColumns.config.select);
    expect(idsOf(revised)).toEqual([matching.id]);
    expect(idsOf(revised)).not.toContain(nonmatching.id);
    await expect
      .poll(() =>
        failures.some(
          q =>
            q.failurePhase === 'revision-change' &&
            q.transportError === 'net::ERR_ABORTED' &&
            !q.fixtureCleanup,
        ),
      )
      .toBe(true);
    expect(revised.pages[0].meta.map((c: any) => c.name)).toEqual([
      'Timestamp',
      'event_id',
      'Body',
      'revision_delay',
    ]);

    phase = 'last-owner-disposal';
    boundaries.push({ phase, at: new Date().toISOString() });
    const disposalStart = queries.length;
    await context.setOffline(true);
    await context.setOffline(false);
    await expect
      .poll(() =>
        queries
          .slice(disposalStart)
          .some(q => q.sql.includes('revision_delay')),
      )
      .toBe(true);
    await dashboard.deleteTile(0);
    await expect(dashboard.getTiles()).toHaveCount(0);
    await expect
      .poll(() =>
        failures.some(
          q =>
            q.failurePhase === 'last-owner-disposal' &&
            q.transportError === 'net::ERR_ABORTED' &&
            !q.fixtureCleanup,
        ),
      )
      .toBe(true);
    const ownedRequests = () =>
      queries.filter(
        q => q.sql.includes('revision_delay') && q.sql.includes(session.run),
      ).length;
    const afterDisposal = ownedRequests();
    await context.setOffline(true);
    await context.setOffline(false);
    await page.waitForTimeout(1000);
    expect(ownedRequests()).toBe(afterDisposal);
    evidence.cancellationScope =
      'Actual packaged browser request aborted by last Query observer disposal. Upstream ClickHouse cancellation is not asserted.';

    phase = 'permanent-controls';
    const permanentControls: Record<string, any>[] = [];
    evidence.permanentControls = permanentControls;
    for (const sql of [
      'SELECT 1',
      'SELECT missing_accounting_column FROM default.otel_logs',
      "INSERT INTO default.otel_logs (Body) VALUES ('forbidden-accounting')",
      'SELECT 1; DROP TABLE default.otel_logs',
      'SELECT 1 SETTINGS readonly=0',
    ]) {
      const response = await page.request.post(
        `${session.baseURL}/api/clickhouse-proxy`,
        {
          headers: {
            'content-type': 'text/plain',
            'x-hyperdx-connection-id': source.connection,
          },
          data: sql,
        },
      );
      const body = await response.text();
      permanentControls.push({
        sql,
        status: response.status(),
        body,
        bodySha256: createHash('sha256').update(body).digest('hex'),
      });
      if (sql === 'SELECT 1') expect(response.status()).toBe(200);
      else expect(response.status()).toBeGreaterThanOrEqual(400);
      expect(response.status()).not.toBe(502);
    }
    const other = await browser.newContext();
    try {
      const password = `LocalProof#Aa1${randomBytes(16).toString('hex')}`;
      const email = `accounting-other-${session.run}@example.invalid`;
      const identity = await seedPackagedViewer(session.run, email, password);
      const login = await other.request.post(
        `${session.baseURL}/api/login/password`,
        { data: { email, password } },
      );
      expect(login.status()).toBe(200);
      const refused = await other.request.post(
        `${session.baseURL}/api/clickhouse-proxy`,
        {
          headers: {
            'content-type': 'text/plain',
            'x-hyperdx-connection-id': source.connection,
          },
          data: 'SELECT 1',
        },
      );
      expect(refused.status()).toBe(404);
      evidence.foreignControl = {
        identity,
        status: refused.status(),
        body: await refused.text(),
      };
    } finally {
      await other.close();
    }
    const anonymous = await browser.newContext();
    try {
      const response = await anonymous.request.post(
        `${session.baseURL}/api/clickhouse-proxy`,
        {
          headers: {
            'content-type': 'text/plain',
            'x-hyperdx-connection-id': source.connection,
          },
          data: 'SELECT 1',
        },
      );
      expect(response.status()).toBe(401);
      evidence.anonymousControl = {
        status: response.status(),
        body: await response.text(),
      };
    } finally {
      await anonymous.close();
    }
    await expect.poll(() => pending.size).toBe(0);
    await Promise.all(reads);
    // Every HTTP failure is constrained to this run's actual storage outage.
    for (const q of queries.filter(q => q.status >= 400)) {
      expect(['failed-refetch', 'failed-retry']).toContain(q.phase);
      expect(q.status).toBe(502);
      expect(q.body).toBeTruthy();
      expect(q.bodySha256).toBeTruthy();
    }
    for (const q of failures.filter(
      q => q.transportError && !q.fixtureCleanup,
    )) {
      expect([
        'offline-ingestion',
        'revision-change',
        'last-owner-disposal',
      ]).toContain(q.failurePhase);
      if (q.failurePhase === 'last-owner-disposal')
        expect(q.transportError).toBe('net::ERR_ABORTED');
    }
    expect(pageErrors).toEqual([]);
    expect(rowReceipts().some(q => q.phase === 'failed-refetch')).toBe(false);
    evidence.pendingAtBoundary = pending.size;
    await page.screenshot({
      path: testInfo.outputPath('shared-query-accounting.png'),
    });
    evidence.status = 'passed';
  } finally {
    if (storageDown) await command('query-outage', { down: false });
    closing = true;
    await context.close();
    await Promise.allSettled(reads);
    evidence.finalPhase = phase;
    evidence.pendingAfterClosure = pending.size;
    const directory = process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT;
    if (directory)
      await writeFile(
        join(directory, 'query-accounting.json'),
        JSON.stringify(evidence, null, 2) + '\n',
        { mode: 0o600 },
      );
  }
});
