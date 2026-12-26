import { createHash, randomBytes } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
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
              Array.isArray(q.meta?.windowDurationsSeconds) &&
              q.queryKey[1]?.select?.some(
                (s: any) => s.alias === 'upstream_delay',
              ),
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
            pageParams: q.state.data?.pageParams,
            pages: (q.state.data?.pages ?? []).map((p: any) => ({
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

const fixturePrivateValues: string[] = [];
const scrub = (value: unknown) =>
  fixturePrivateValues
    .filter(Boolean)
    .flatMap(value => [
      value,
      encodeURIComponent(value),
      Buffer.from(value).toString('base64'),
    ])
    .reduce(
      (text, value) => text.replaceAll(value, '<private-fixture-value>'),
      String(value),
    )
    .replace(
      /(^|\n)\s*(?:-\s*)?(?:cookie|set-cookie|authorization|x-clickhouse-(?:key|user))\s*:[^\r\n]*/gi,
      '$1<credential header removed>',
    );
function safeError(error: unknown) {
  const result = new Error(
    scrub(error instanceof Error ? error.message : error),
  );
  if (error instanceof Error && error.stack) result.stack = scrub(error.stack);
  return result;
}

test('last owner and revision cancel upstream while a shared owner completes', async ({
  browser,
  request,
}) => {
  const control = process.env.CLICKSEC_RELEASE_CONTROL_URL!;
  fixturePrivateValues.push(control, new URL(control).pathname.split('/')[1]);
  try {
    const observe = async (kind: string, id: string) => {
      const response = await request.get(
        `${control}/${kind}?id=${encodeURIComponent(id)}`,
      );
      expect(response.status()).toBe(200);
      return response.json();
    };
    const sessionResponse = await request.get(`${control}/session`);
    expect(sessionResponse.status()).toBe(200);
    const session = await sessionResponse.json();
    fixturePrivateValues.push(
      session.cookie,
      session.cookie.slice(session.cookie.indexOf('=') + 1),
    );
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
    const queries: any[] = [],
      reads: Promise<void>[] = [],
      cases: any[] = [],
      errors: string[] = [];
    const receipts = new WeakMap<import('@playwright/test').Request, any>();
    let phase = 'setup',
      closing = false;
    const evidence: any = {
      status: 'outcome-unknown',
      run: session.run,
      queries,
      cases,
      errors,
    };
    evidence.evidenceWriteErrors = [];
    let evidenceWrites = Promise.resolve();
    const checkpoint = () => {
      const bytes = scrub(JSON.stringify(evidence, null, 2)) + '\n';
      const destination = join(
        process.env.CLICKSEC_RELEASE_BROWSER_OUTPUT!,
        'upstream-cancellation.json',
      );
      evidenceWrites = evidenceWrites
        .then(async () => {
          await writeFile(destination + '.tmp', bytes, { mode: 0o600 });
          await rename(destination + '.tmp', destination);
        })
        .catch(error => {
          evidence.evidenceWriteErrors.push(scrub(error));
          evidence.status = 'outcome-unknown';
        });
      return evidenceWrites;
    };
    page.on('pageerror', e => errors.push(scrub(e.message)));
    const isProxy = (req: import('@playwright/test').Request) =>
      new URL(req.url()).pathname === '/api/clickhouse-proxy';
    page.on('request', req => {
      if (!isProxy(req)) return;
      const q = {
        ...capturePublicQuery(req),
        phase,
        startedAt: new Date().toISOString(),
      };
      queries.push(q);
      receipts.set(req, q);
      void checkpoint();
    });
    page.on('requestfailed', req => {
      if (!isProxy(req)) return;
      Object.assign(receipts.get(req), {
        transportError: req.failure()?.errorText,
        failedAt: new Date().toISOString(),
        fixtureCleanup: closing,
      });
    });
    page.on('response', response => {
      if (!isProxy(response.request())) return;
      reads.push(
        (async () => {
          const q = receipts.get(response.request());
          q.status = response.status();
          q.headersAt = new Date().toISOString();
          const failure = await finishObservedResponse(page, response);
          if (failure) {
            q.bodyUnavailable = String(failure);
            return;
          }
          q.body = await response.text();
          q.bodySha256 = createHash('sha256').update(q.body).digest('hex');
          q.completedAt = new Date().toISOString();
        })(),
      );
    });
    const select = [
      { valueExpression: 'Timestamp', aggFn: 'none' },
      { valueExpression: 'Body', aggFn: 'none' },
      {
        valueExpression:
          '(SELECT sum(sleepEachRow(0.1)) FROM numbers(100) SETTINGS max_block_size=10)',
        aggFn: 'none',
        alias: 'upstream_delay',
      },
    ];
    const create = async (count: number) => {
      const config = {
        name: 'Upstream cancellation',
        source: session.sourceId,
        displayType: 'table',
        select,
        where: `LogAttributes['proof.run']='${session.run}'`,
        whereLanguage: 'sql',
        orderBy: 'Timestamp DESC',
        limit: { limit: 5 },
      };
      const response = await page.request.post(
        `${session.baseURL}/api/dashboards`,
        {
          data: {
            name: `Upstream ${phase}`,
            tags: [],
            tiles: Array.from({ length: count }, (_, i) => ({
              id: `cancel-${i}`,
              x: i * 6,
              y: 0,
              w: 6,
              h: 4,
              config,
            })),
          },
        },
      );
      expect(response.status()).toBe(200);
      const saved = await response.json();
      await page.goto(
        `${session.baseURL}/dashboards/${saved.id}?from=${session.now - 60000}&to=${session.now + 30000}&whereLanguage=lucene`,
      );
      await expect(dashboard.getTiles()).toHaveCount(count);
      await expect
        .poll(
          async () => {
            const q = (await sharedQueries(page, session.sourceId))[0];
            return (
              q?.fetchStatus === 'idle' &&
              q.pages.some((p: any) =>
                p.rows.some(
                  (r: any) => r.Body === `upstream-cancellation-${session.run}`,
                ),
              )
            );
          },
          { timeout: 90000 },
        )
        .toBe(true);
      return saved.id;
    };
    const reconnect = async () => {
      const start = queries.length;
      await context.setOffline(true);
      await context.setOffline(false);
      return start;
    };
    const active = async (start: number, owners: number) => {
      let q: any, upstream: any, cache: any;
      await expect
        .poll(
          async () => {
            q = queries
              .slice(start)
              .find(
                q =>
                  q.sql.includes('upstream_delay') &&
                  !q.transportError &&
                  !q.completedAt,
              );
            if (!q?.queryId) return false;
            upstream = await observe('process', q.queryId);
            cache = (await sharedQueries(page, session.sourceId))[0];
            return (
              upstream.rows.length === 1 &&
              cache?.observers === owners &&
              cache.fetchStatus === 'fetching'
            );
          },
          { timeout: 30000 },
        )
        .toBe(true);
      expect(q.completedAt).toBeUndefined();
      return { q, upstream, cache };
    };
    const terminal = async (id: string) => {
      let receipt: any;
      await expect
        .poll(
          async () => {
            receipt = await observe('terminal', id);
            return receipt.rows.some(
              (r: any) =>
                r.type === 'QueryFinish' ||
                r.type === 'ExceptionWhileProcessing' ||
                r.type === 'ExceptionBeforeStart',
            );
          },
          { timeout: 30000 },
        )
        .toBe(true);
      return receipt;
    };
    try {
      phase = 'shared-survivor';
      let start = queries.length;
      const sharedId = await create(2);
      start = await reconnect();
      const shared = await active(start, 2);
      const record: any = { phase, dashboardId: sharedId, before: shared };
      cases.push(record);
      record.actionStartedAt = new Date().toISOString();
      await dashboard.deleteTile(0);
      await expect(dashboard.getTiles()).toHaveCount(1);
      record.actionCompletedAt = new Date().toISOString();
      record.after = {
        upstream: await observe('process', shared.q.queryId),
        cache: (await sharedQueries(page, session.sourceId))[0],
      };
      expect(record.after.upstream.rows).toHaveLength(1);
      expect(record.after.cache.observers).toBe(1);
      expect(record.after.cache.fetchStatus).toBe('fetching');
      expect(record.after.cache.hash).toBe(shared.cache.hash);
      await expect
        .poll(() => Boolean(shared.q.completedAt), { timeout: 30000 })
        .toBe(true);
      expect(shared.q.status).toBe(200);
      expect(shared.q.transportError).toBeUndefined();
      expect(shared.q.body).toContain(`upstream-cancellation-${session.run}`);
      record.terminal = await terminal(shared.q.queryId);
      const finished = record.terminal.rows.find(
        (r: any) => r.type === 'QueryFinish',
      );
      expect(finished.exception_code).toBe(0);
      expect(Number(finished.result_rows)).toBe(1);
      const rootRequests = queries.slice(start).filter(q => {
        const offset = /OFFSET\s+\{([^:]+):/.exec(q.sql)?.[1];
        return (
          q.sql.includes('upstream_delay') &&
          offset &&
          q.parameters[`param_${offset}`] === '0'
        );
      });
      expect(rootRequests).toHaveLength(1);
      await expect
        .poll(
          async () =>
            (await sharedQueries(page, session.sourceId))[0]?.fetchStatus,
          { timeout: 30000 },
        )
        .toBe('idle');
      record.completedCache = (await sharedQueries(page, session.sourceId))[0];
      await checkpoint();
      await dashboard.deleteTile(0);
      for (const mode of ['last-owner-disposal', 'revision-change']) {
        phase = mode;
        start = queries.length;
        const id = await create(1);
        start = await reconnect();
        const current = await active(start, 1);
        const row: any = { phase, dashboardId: id, before: current };
        cases.push(row);
        row.actionStartedAt = new Date().toISOString();
        if (mode === 'last-owner-disposal') {
          await dashboard.deleteTile(0);
          await expect(dashboard.getTiles()).toHaveCount(0);
        } else
          await dashboard.setGlobalFilter(
            `Body:"upstream-cancellation-${session.run}"`,
          );
        row.actionCompletedAt = new Date().toISOString();
        await expect
          .poll(() => current.q.transportError)
          .toBe('net::ERR_ABORTED');
        // Retain the complete terminal outcome before asserting cancellation, so
        // a baseline that naturally completes remains a demonstrated failure.
        row.terminal = await terminal(current.q.queryId);
        row.afterProcess = await observe('process', current.q.queryId);
        await checkpoint();
        expect(row.afterProcess.rows).toHaveLength(0);
        const cancelled = row.terminal.rows.find(
          (r: any) =>
            r.type === 'ExceptionWhileProcessing' ||
            r.type === 'ExceptionBeforeStart',
        );
        expect(
          cancelled,
          'Cancelled query must have an upstream exception terminal',
        ).toBeTruthy();
        expect(cancelled.exception_code).toBe(394);
        // Scalar-subquery preparation may cancel before the main pipeline's
        // QueryStart log. The pre-action process/progress receipt establishes
        // that this exact request was already executing upstream work.
        expect(Number(current.upstream.rows[0].read_rows)).toBeGreaterThan(0);
        expect(Number.isFinite(Number(current.upstream.rows[0].elapsed))).toBe(
          true,
        );
        expect(Number(current.upstream.rows[0].elapsed)).toBeGreaterThan(0);
        expect(Number(cancelled.query_duration_ms)).toBeGreaterThan(
          Number(current.upstream.rows[0].elapsed) * 1000,
        );
        expect(
          row.terminal.rows.some((r: any) => r.type === 'QueryFinish'),
        ).toBe(false);
        expect(Number(cancelled.query_duration_ms)).toBeLessThan(
          Number(finished.query_duration_ms),
        );
        if (mode === 'revision-change') {
          const next = await active(queries.indexOf(current.q) + 1, 1);
          row.replacement = next;
          expect(next.q.queryId).not.toBe(current.q.queryId);
          expect(next.cache.hash).not.toBe(current.cache.hash);
          row.replacementTerminal = await terminal(next.q.queryId);
          const replacementFinish = row.replacementTerminal.rows.find(
            (r: any) => r.type === 'QueryFinish',
          );
          expect(replacementFinish.exception_code).toBe(0);
          expect(Number(replacementFinish.result_rows)).toBe(1);
          await expect
            .poll(
              async () => {
                const caches = await sharedQueries(page, session.sourceId);
                return caches.some(
                  (cache: any) =>
                    cache.hash === next.cache.hash &&
                    cache.status === 'success' &&
                    cache.fetchStatus === 'idle' &&
                    cache.pages.some((p: any) =>
                      p.rows.some(
                        (r: any) =>
                          r.Body === `upstream-cancellation-${session.run}`,
                      ),
                    ),
                );
              },
              { timeout: 30000 },
            )
            .toBe(true);
          row.replacementCache = await sharedQueries(page, session.sourceId);
          row.replacementTransport = next.q.completedAt
            ? 'complete body'
            : 'partial transport; upstream finish and decoded cache row only';
          const confirmationStart = queries.length;
          await context.setOffline(true);
          await context.setOffline(false);
          const confirmed = await active(confirmationStart, 1);
          row.revisedConfirmation = confirmed;
          expect(confirmed.cache.hash).toBe(next.cache.hash);
          await expect
            .poll(() => Boolean(confirmed.q.completedAt), { timeout: 30000 })
            .toBe(true);
          expect(confirmed.q.status).toBe(200);
          expect(confirmed.q.body).toContain(
            `upstream-cancellation-${session.run}`,
          );
          expect(confirmed.q.transportError).toBeUndefined();
          row.confirmationTerminal = await terminal(confirmed.q.queryId);
          expect(
            row.confirmationTerminal.rows.find(
              (r: any) => r.type === 'QueryFinish',
            ).exception_code,
          ).toBe(0);
          await expect
            .poll(async () =>
              (await sharedQueries(page, session.sourceId)).some(
                (cache: any) =>
                  cache.hash === next.cache.hash &&
                  cache.status === 'success' &&
                  cache.fetchStatus === 'idle' &&
                  cache.pages.some((p: any) =>
                    p.rows.some(
                      (r: any) =>
                        r.Body === `upstream-cancellation-${session.run}`,
                    ),
                  ),
              ),
            )
            .toBe(true);
          row.confirmedCache = await sharedQueries(page, session.sourceId);
          await dashboard.deleteTile(0);
        } else {
          const ownedCount = () =>
            queries.filter(
              q =>
                q.sql.includes('upstream_delay') && q.sql.includes(session.run),
            ).length;
          const count = ownedCount();
          await context.setOffline(true);
          await context.setOffline(false);
          await page.waitForTimeout(1000);
          expect(ownedCount()).toBe(count);
        }
      }
      phase = 'read-auth-controls';
      evidence.controls = [];
      for (const sql of [
        'SELECT 1',
        'SELECT missing_cancel_column FROM default.otel_logs',
        'KILL QUERY WHERE 1',
        "INSERT INTO default.otel_logs (Body) VALUES ('forbidden')",
        'SELECT 1; DROP TABLE default.otel_logs',
        'SELECT 1 SETTINGS readonly=0',
      ]) {
        const r = await page.request.post(
          `${session.baseURL}/api/clickhouse-proxy`,
          {
            headers: {
              'content-type': 'text/plain',
              'x-hyperdx-connection-id': session.connectionId,
            },
            data: sql,
          },
        );
        const body = await r.text();
        evidence.controls.push({
          sql,
          status: r.status(),
          body,
          sha256: createHash('sha256').update(body).digest('hex'),
        });
        if (sql === 'SELECT 1') expect(r.status()).toBe(200);
        else expect(r.status()).toBeGreaterThanOrEqual(400);
        expect(r.status()).not.toBe(502);
      }
      const foreign = await browser.newContext();
      try {
        const password = `LocalProof#Aa1${randomBytes(16).toString('hex')}`;
        fixturePrivateValues.push(password);
        const email = `cancel-other-${session.run}@example.invalid`;
        evidence.foreignIdentity = await seedPackagedViewer(
          session.run,
          email,
          password,
        );
        const foreignLogin = await foreign.request.post(
          `${session.baseURL}/api/login/password`,
          { data: { email, password } },
        );
        expect(foreignLogin.status()).toBe(200);
        const foreignState = await foreign.request.storageState();
        for (const cookie of foreignState.cookies)
          fixturePrivateValues.push(
            cookie.value,
            `${cookie.name}=${cookie.value}`,
          );
        const r = await foreign.request.post(
          `${session.baseURL}/api/clickhouse-proxy`,
          {
            headers: {
              'content-type': 'text/plain',
              'x-hyperdx-connection-id': session.connectionId,
            },
            data: 'SELECT 1',
          },
        );
        evidence.foreign = { status: r.status(), body: await r.text() };
        expect(r.status()).toBe(404);
      } finally {
        await foreign.close();
      }
      const anonymous = await browser.newContext();
      try {
        const r = await anonymous.request.post(
          `${session.baseURL}/api/clickhouse-proxy`,
          {
            headers: {
              'content-type': 'text/plain',
              'x-hyperdx-connection-id': session.connectionId,
            },
            data: 'SELECT 1',
          },
        );
        evidence.anonymous = { status: r.status(), body: await r.text() };
        expect(r.status()).toBe(401);
      } finally {
        await anonymous.close();
      }
      expect(errors).toEqual([]);
      evidence.status = 'passed';
    } catch (error) {
      evidence.failure = {
        message: scrub(error instanceof Error ? error.message : error),
        phase,
      };
      throw safeError(error);
    } finally {
      evidence.beforeCleanupAt = new Date().toISOString();
      evidence.finalUpstreamReadback = [];
      for (const q of queries.filter(
        q => q.sql.includes('upstream_delay') && q.queryId,
      )) {
        try {
          const upstream = await observe('process', q.queryId);
          const outcome = await terminal(q.queryId);
          evidence.finalUpstreamReadback.push({
            queryId: q.queryId,
            upstream,
            outcome,
            observedBeforeContextClosure: true,
          });
        } catch (error) {
          evidence.finalUpstreamReadback.push({
            queryId: q.queryId,
            error: scrub(error),
          });
          evidence.status = 'outcome-unknown';
        }
        await checkpoint();
      }
      closing = true;
      evidence.contextCleanupStartedAt = new Date().toISOString();
      try {
        await context.close();
      } catch (error) {
        errors.push(scrub(error));
        evidence.status = 'outcome-unknown';
      }
      const settledReads = await Promise.allSettled(reads);
      const rejectedReads = settledReads.filter(r => r.status === 'rejected');
      if (rejectedReads.length) {
        evidence.status = 'outcome-unknown';
        evidence.responseReadErrors = rejectedReads.map(r => scrub(r.reason));
      }
      evidence.finalPhase = phase;
      if (evidence.evidenceWriteErrors.length || errors.length)
        evidence.status = 'outcome-unknown';
      await checkpoint();
    }
    if (evidence.evidenceWriteErrors.length)
      throw new Error('Final evidence persistence failed after cleanup');
  } catch (error) {
    throw safeError(error);
  }
});
