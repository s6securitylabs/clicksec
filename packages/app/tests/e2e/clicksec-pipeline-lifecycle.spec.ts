import type { Page, Route } from '@playwright/test';

import { expect, test } from './utils/base-test';

const PIPELINE_ID = '507f1f77bcf86cd799439011';
const OPERATION_ID = '507f1f77bcf86cd799439090';
const DESTINATION_ID = '20000000-0000-4000-8000-000000000091';

const pipeline = {
  id: PIPELINE_ID,
  schemaVersion: 1,
  version: 1,
  name: 'Security delivery',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'remote' }],
  destinations: [
    {
      destinationId: DESTINATION_ID,
      name: 'remote',
      kind: 'otlp-http',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://events.example.test:4310',
    },
  ],
  createdAt: '2026-09-04T01:00:00.000Z',
  updatedAt: '2026-09-04T01:00:00.000Z',
};

const operation = {
  id: OPERATION_ID,
  pipelineId: PIPELINE_ID,
  state: 'quiescing',
  active: true,
  originalDeadline: '2026-09-04T03:00:00.000Z',
  denominator: {
    members: [
      { gatewayId: 'gateway-a', incarnation: 'gateway-run-a' },
      { gatewayId: 'gateway-b', incarnation: 'gateway-run-b' },
    ],
    receipts: [
      {
        gatewayId: 'gateway-a',
        incarnation: 'gateway-run-a',
        fenceEpoch: 17,
        priorRevision: 1,
        lastOldSequence: 91,
      },
    ],
    lostMembers: [
      {
        member: {
          gatewayId: 'gateway-b',
          incarnation: 'gateway-run-b',
        },
        disposition: 'return_required',
        reason: 'The gateway must return before the saved range is known',
        sinks: [],
      },
    ],
    retention: { effectiveMs: 86_400_000, safetyMarginMs: 3_600_000 },
  },
};

const lake = {
  status: 'partial',
  healthy: false,
  freshness: 'fresh',
  counts: {
    accepted: 92,
    committed: null,
    rejected: 0,
    replayed: null,
    restored: null,
  },
  policy: { version: 'delivery-policy-1', state: 'active' },
  compaction: { state: 'unknown' },
  divergence: ['archive-count-unavailable'],
  actions: ['re-observe'],
  observationPrecisionMs: 1_000,
};

const delivery = {
  pipelineId: PIPELINE_ID,
  worstKnownAvailability: 'unknown',
  telemetry: {
    status: 'not-observed',
    unknown: true,
    snapshot: {
      status: 'unavailable',
      provenance: 'advisory',
      reason: 'missing',
    },
  },
  destinations: [],
};

const jsonBody = (route: Route) => route.request().postDataJSON();

async function installRoutes(page: Page) {
  let currentOperation: typeof operation | undefined;
  const counts = new Map<string, number>();
  const count = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);

  await page.route(/\/api\/pipelines(?:\/.*)?$/u, async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const key = `${method} ${path}`;
    count(key);

    if (path === '/api/pipelines' && method === 'GET') {
      return route.fulfill({ json: [pipeline] });
    }
    if (path === '/api/pipelines/secrets') {
      return route.fulfill({ json: [] });
    }
    if (path.endsWith('/versions')) return route.fulfill({ json: [] });
    if (path.endsWith('/delivery')) return route.fulfill({ json: delivery });
    if (path.endsWith('/lake/status')) return route.fulfill({ json: lake });
    if (path.endsWith('/lifecycle-operations') && method === 'GET') {
      return route.fulfill({
        json: { operations: currentOperation ? [currentOperation] : [] },
      });
    }
    if (path === `/api/pipelines/${PIPELINE_ID}` && method === 'PUT') {
      expect(jsonBody(route)).toMatchObject({ version: 1 });
      currentOperation = operation;
      return route.fulfill({
        status: 202,
        json: {
          reason: 'pipeline-lifecycle-selected',
          operation: currentOperation,
        },
      });
    }
    if (
      path.endsWith(`/lifecycle-operations/${OPERATION_ID}/cancel`) &&
      method === 'POST'
    ) {
      currentOperation = { ...operation, state: 'cancelling' };
      return route.fulfill({ status: 202, json: currentOperation });
    }
    if (
      method === 'DELETE' ||
      path.endsWith('/rollbacks') ||
      path.endsWith('/bundles/imports')
    ) {
      return route.fulfill({
        status: 409,
        json: {
          message: 'Current delivery cannot be changed safely',
          reason: 'phase8-drain-required',
        },
      });
    }
    return route.fulfill({ status: 404, json: { message: 'Not found' } });
  });

  return { count: (key: string) => counts.get(key) ?? 0 };
}

test.describe.serial('ClickSec durable delivery lifecycle', () => {
  test('uses server truth with zero browser retries on desktop and narrow layouts', async ({
    page,
  }) => {
    const routes = await installRoutes(page);
    await page.setViewportSize({ width: 1440, height: 1_000 });
    await page.goto('/pipelines?evidence=durable-delivery');

    await expect(
      page.getByRole('heading', { name: 'Durable delivery and archive' }),
    ).toBeVisible();
    await expect(page.getByText('Some checks are unavailable')).toBeVisible();

    await page.getByLabel('Pipeline name').fill('Security delivery updated');
    const save = page.getByRole('button', { name: 'Save draft' });
    await save.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Preserving current delivery')).toBeVisible();
    await expect(page.getByText('Saved through item 91')).toBeVisible();
    await expect(
      page.getByText('This gateway must return before continuing'),
    ).toBeVisible();
    expect(routes.count(`PUT /api/pipelines/${PIPELINE_ID}`)).toBe(1);

    const cancel = page.getByRole('button', { name: 'Cancel this change' });
    await cancel.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('Cancelling safely')).toBeVisible();
    expect(
      routes.count(
        `POST /api/pipelines/${PIPELINE_ID}/lifecycle-operations/${OPERATION_ID}/cancel`,
      ),
    ).toBe(1);

    const blocked = await page.evaluate(async pipelineId => {
      const calls = [
        fetch(`/api/pipelines/${pipelineId}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedVersion: 1 }),
        }),
        fetch(`/api/pipelines/${pipelineId}/rollbacks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedVersion: 1, targetVersion: 1 }),
        }),
        fetch('/api/pipelines/bundles/imports', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ bundle: 'AA', expectedVersion: 1 }),
        }),
      ];
      return Promise.all(
        calls.map(async request => {
          const response = await request;
          return {
            status: response.status,
            reason: (await response.json()).reason,
          };
        }),
      );
    }, PIPELINE_ID);
    expect(blocked).toEqual([
      { status: 409, reason: 'phase8-drain-required' },
      { status: 409, reason: 'phase8-drain-required' },
      { status: 409, reason: 'phase8-drain-required' },
    ]);

    await page.setViewportSize({ width: 390, height: 844 });
    const dimensions = await page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(dimensions.scrollWidth).toBeLessThanOrEqual(
      dimensions.clientWidth + 1,
    );
    await expect(page.getByText('gateway-b')).toBeVisible();
  });
});
