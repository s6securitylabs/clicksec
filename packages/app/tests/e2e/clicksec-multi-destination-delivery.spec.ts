import fs from 'node:fs';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';

import { expect, test } from './utils/base-test';

type AxeViolation = {
  id: string;
  impact: string | null;
  nodes: Array<{ target: string[] }>;
};

declare global {
  interface Window {
    axe: {
      run: (
        element: Element,
        options: object,
      ) => Promise<{ violations: AxeViolation[] }>;
    };
  }
}

const PIPELINE_ID = '507f1f77bcf86cd799439071';
const SECRET_CANARY = 'CLICKSEC-07B07-WRITE-ONLY-CANARY';
const RUNTIME_CANARY = 'gateway--raw-runtime-id-must-not-render';
const TEAM_CANARY = '507f1f77bcf86cd799439099';
const PROVENANCE_CANARY = 'raw metric provenance must not render';
const OPAQUE_BUNDLE = Buffer.from([7, 11, 0, 255, 42, 9]);
const EVIDENCE_DIR = path.resolve(
  __dirname,
  '../../test-results/pictures/multi-destination-delivery',
);

const SCREENSHOTS = {
  desktop: '01-pipelines-delivery-desktop.png',
  drainRequired: '02-pipelines-drain-required.png',
  narrow: '03-pipelines-delivery-narrow.png',
  fleet: '04-fleet-backlog-narrow.png',
  transfer: '05-pipelines-secret-bundle.png',
} as const;

const INTERCEPTION_CONTRACT = new Set([
  'GET /api/agents/summary',
  'GET /api/pipelines',
  'GET /api/pipelines/secrets',
  'POST /api/pipelines/secrets',
  `GET /api/pipelines/${PIPELINE_ID}/versions`,
  `GET /api/pipelines/${PIPELINE_ID}/delivery`,
  `PUT /api/pipelines/${PIPELINE_ID}`,
  `POST /api/pipelines/${PIPELINE_ID}/versions/3/bundle`,
  'POST /api/pipelines/bundles/imports/preview',
]);

const ids = {
  clickhouse: '00000000-0000-4000-8000-000000000071',
  'otlp-grpc': '00000000-0000-4000-8000-000000000072',
  kafka: '00000000-0000-4000-8000-000000000073',
  'splunk-hec': '00000000-0000-4000-8000-000000000074',
  file: '00000000-0000-4000-8000-000000000075',
} as const;

const pipeline = {
  id: PIPELINE_ID,
  schemaVersion: 1,
  version: 3,
  name: 'Security fanout',
  enabled: true,
  target: { role: 'gateway' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: Object.keys(ids).map(name => ({ from: 'otlp-in', to: name })),
  destinations: [
    {
      destinationId: ids.clickhouse,
      name: 'clickhouse',
      kind: 'clickhouse',
      enabled: true,
      signals: ['logs', 'metrics', 'traces'],
    },
    {
      destinationId: ids['otlp-grpc'],
      name: 'otlp-grpc',
      kind: 'otlp-grpc',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://collector.example.test',
      authorization: {
        secretRef: { kind: 'env', name: 'OTLP_AUTHORIZATION' },
      },
    },
    {
      destinationId: ids.kafka,
      name: 'kafka',
      kind: 'kafka',
      enabled: true,
      signals: ['logs'],
      brokers: ['tls://broker.example.test:9093'],
      topics: { logs: 'logs', metrics: 'metrics', traces: 'traces' },
    },
    {
      destinationId: ids['splunk-hec'],
      name: 'splunk-hec',
      kind: 'splunk-hec',
      enabled: true,
      signals: ['logs'],
      endpoint: 'https://splunk.example.test',
      token: { secretRef: { kind: 'env', name: 'SPLUNK_HEC_TOKEN' } },
    },
    {
      destinationId: ids.file,
      name: 'file',
      kind: 'file',
      enabled: false,
      signals: ['logs'],
      format: 'json',
    },
  ],
  createdAt: '2026-08-31T20:00:00.000Z',
  updatedAt: '2026-08-31T21:00:00.000Z',
};

const draftPipeline = {
  ...pipeline,
  id: '507f1f77bcf86cd799439072',
  name: 'Draft archive route',
  enabled: false,
  version: 1,
};

const samplingWindow = {
  start: '2026-08-31T21:56:15.000Z',
  end: '2026-08-31T22:01:15.000Z',
  sampleIntervalSeconds: 15,
};
const absentFailure = {
  retry: { status: 'not-observed', inFlightRequests: null },
  terminal: { status: 'not-observed', failed: null },
  overflow: {
    status: 'not-observed',
    dropped: null,
    payloadRecoverable: false,
    genericPayloadDlq: false,
  },
};

const status = (
  name: keyof typeof ids,
  input: Record<string, unknown> = {},
) => ({
  destinationId: ids[name],
  name,
  kind: name,
  enabled: name !== 'file',
  availability: name === 'file' ? 'disabled' : 'healthy',
  effectiveStatus: name === 'file' ? 'disabled' : 'healthy',
  telemetry: {
    completeness: 'complete',
    freshness: 'fresh',
    observedAt: '2026-08-31T22:01:15.000Z',
  },
  signals: {
    logs: {
      sent: 120,
      throughputPerSecond: 8,
      failureEvidence: absentFailure,
    },
  },
  queue: { size: 0, capacity: 1000, pressure: 0 },
  continuousBacklogAge: {
    basis: 'sampled-continuously-positive-queue-run',
    status: name === 'file' ? 'unknown' : 'clear',
    ageSeconds: name === 'file' ? null : 0,
    lowerBound: false,
    observedAt: name === 'file' ? null : '2026-08-31T22:01:15.000Z',
    window: samplingWindow,
    precisionSeconds: 15,
    ...(name === 'file' ? { reason: 'disabled' } : {}),
  },
  ...input,
});

const delivery = {
  pipelineId: PIPELINE_ID,
  // Deliberately pass-shaped aggregate: the UI must recompute the failing peer.
  worstKnownAvailability: 'healthy',
  telemetry: {
    status: 'partial',
    unknown: true,
    snapshot: { status: 'available', provenance: 'advisory' },
  },
  destinations: [
    status('clickhouse'),
    status('otlp-grpc', {
      availability: 'failing',
      effectiveStatus: 'failing',
      telemetry: {
        completeness: 'partial',
        freshness: 'stale',
        observedAt: '2026-08-31T22:00:30.000Z',
      },
      signals: {
        logs: {
          sent: 12,
          throughputPerSecond: 0,
          failureEvidence: {
            retry: { status: 'retrying', inFlightRequests: 1 },
            terminal: { status: 'observed', failed: 2 },
            overflow: {
              status: 'proven-drop',
              dropped: 4,
              payloadRecoverable: false,
              genericPayloadDlq: false,
            },
          },
        },
      },
      queue: { size: 500, capacity: 1000, pressure: 0.5 },
      continuousBacklogAge: {
        basis: 'sampled-continuously-positive-queue-run',
        status: 'lower-bound',
        ageSeconds: 45,
        lowerBound: true,
        observedAt: '2026-08-31T22:01:15.000Z',
        window: samplingWindow,
        precisionSeconds: 15,
      },
      runtimeId: RUNTIME_CANARY,
      teamId: TEAM_CANARY,
      metricProvenance: PROVENANCE_CANARY,
    }),
    status('kafka', {
      continuousBacklogAge: {
        basis: 'sampled-continuously-positive-queue-run',
        status: 'stale',
        ageSeconds: 30,
        lowerBound: false,
        observedAt: '2026-08-31T22:00:30.000Z',
        window: samplingWindow,
        precisionSeconds: 15,
        reason: 'sample-gap',
      },
    }),
    status('splunk-hec', {
      continuousBacklogAge: {
        basis: 'sampled-continuously-positive-queue-run',
        status: 'unknown',
        ageSeconds: null,
        lowerBound: false,
        observedAt: null,
        window: samplingWindow,
        precisionSeconds: 15,
        reason: 'missing-series',
      },
    }),
    status('file'),
  ],
  rawPromql: PROVENANCE_CANARY,
};

const importPreview = {
  schemaVersion: 1,
  definitionHash: 'a'.repeat(64),
  collectorVersion: 'v0.167.0',
  summary: { received: 1, kept: 1, dropped: 0 },
  results: [
    {
      id: 'fixture-1',
      status: 'kept',
      before: { id: 'fixture-1', body: 'delivery probe' },
      after: { id: 'fixture-1', body: 'delivery probe' },
      diff: [],
      diagnostics: [],
    },
  ],
  diagnostics: [],
};

type SaveOutcome = 'drain' | 'version' | 'success';

async function installRoutes(page: Page, outcomes: SaveOutcome[] = []) {
  let current = structuredClone(pipeline);
  let saveAttempt = 0;
  const mutations: Array<{ method: string; path: string; body: string }> = [];
  const interceptions: string[] = [];

  const recordInterception = (method: string, pathname: string) => {
    const key = `${method} ${pathname}`;
    if (!INTERCEPTION_CONTRACT.has(key)) {
      throw new Error(`Unexpected intercepted request: ${key}`);
    }
    interceptions.push(key);
  };

  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'GET' && url.pathname.startsWith('/api/')) {
      mutations.push({
        method: request.method(),
        path: url.pathname,
        body: request.postData() ?? '',
      });
    }
  });

  await page.route(/\/api\/agents\/summary$/u, route => {
    recordInterception(route.request().method(), '/api/agents/summary');
    return route.fulfill({
      json: {
        status: 'degraded',
        asOf: '2026-08-31T22:01:15.000Z',
        totalAgents: 2,
        drift: { 'in-sync': 1, converging: 0, drifted: 1, unknown: 0 },
        rollout: {
          pending: 0,
          offered: 0,
          applying: 0,
          applied: 1,
          failed: 1,
          stale: 0,
        },
        remoteConfigStatuses: {
          UNSET: 0,
          APPLIED: 1,
          APPLYING: 0,
          FAILED: 1,
          unknown: 0,
        },
        freshness: { fresh: 2, stale: 0 },
        configVersions: { '3': 2 },
        agentVersions: { '0.167.0': 2 },
        topology: { status: 'configured', roles: { edge: 1, gateway: 1 } },
        continuousBacklogAge: {
          basis: 'sampled-continuously-positive-queue-run',
          status: 'lower-bound',
          ageSeconds: 45,
          lowerBound: true,
          observedAt: '2026-08-31T22:01:15.000Z',
          window: samplingWindow,
          precisionSeconds: 15,
        },
        deliveryTelemetry: { status: 'partial', unknown: true },
      },
    });
  });

  await page.route(/\/api\/pipelines(?:\/.*)?$/u, async (route: Route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const method = request.method();
    recordInterception(method, pathname);

    if (pathname === `/api/pipelines/${PIPELINE_ID}/delivery`) {
      return route.fulfill({ json: delivery });
    }
    if (pathname === '/api/pipelines/secrets') {
      if (method === 'POST') {
        return route.fulfill({
          status: 201,
          json: {
            id: '507f1f77bcf86cd799439076',
            name: 'HEC token',
            keyFingerprint: `sha256:${'k'.repeat(43)}`,
            version: 1,
            createdAt: '2026-08-31T22:01:15.000Z',
            updatedAt: '2026-08-31T22:01:15.000Z',
          },
        });
      }
      return route.fulfill({ json: [] });
    }
    if (/\/versions$/u.test(pathname)) return route.fulfill({ json: [] });
    if (/\/versions\/\d+\/bundle$/u.test(pathname)) {
      return route.fulfill({
        headers: {
          'Content-Disposition':
            'attachment; filename="delivery.clicksec-bundle.json"',
          'Content-Type': 'application/octet-stream',
        },
        body: OPAQUE_BUNDLE,
      });
    }
    if (pathname === '/api/pipelines/bundles/imports/preview') {
      return route.fulfill({
        json: {
          status: 'ready',
          bundleDigest: `sha256:${'b'.repeat(43)}`,
          pipelineHash: `sha256:${'h'.repeat(43)}`,
          preview: importPreview,
        },
      });
    }
    if (pathname === '/api/pipelines')
      return route.fulfill({ json: [current, draftPipeline] });
    if (pathname === `/api/pipelines/${PIPELINE_ID}` && method === 'PUT') {
      const outcome = outcomes[saveAttempt] ?? 'success';
      saveAttempt += 1;
      if (outcome === 'drain') {
        return route.fulfill({
          status: 409,
          json: {
            message:
              'This pipeline is on, so its collectors may still hold events waiting to be sent, and this change could lose them.',
            reason: 'phase8-drain-required',
          },
        });
      }
      if (outcome === 'version') {
        current = { ...current, version: current.version + 1 };
        return route.fulfill({
          status: 409,
          json: {
            code: 'version_conflict',
            message: 'Pipeline changed on the server',
          },
        });
      }
      const body = request.postDataJSON();
      current = {
        ...body,
        id: PIPELINE_ID,
        version: body.version + 1,
        createdAt: current.createdAt,
        updatedAt: '2026-08-31T22:02:00.000Z',
      };
      return route.fulfill({ json: current });
    }
    throw new Error(`Missing deterministic fixture for ${method} ${pathname}`);
  });

  return {
    mutations,
    getInterceptions: () => [...interceptions],
    getSaveAttempts: () => saveAttempt,
  };
}

async function applyLightMode(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'hdx-user-preferences',
      JSON.stringify({
        isUTC: true,
        timeFormat: '24h',
        colorMode: 'light',
        font: 'Inter',
      }),
    );
  });
}

async function verifyRealSession(page: Page) {
  const session = await page.evaluate(async () => {
    const response = await fetch('/api/me', { credentials: 'include' });
    const body = response.ok ? await response.json() : null;
    return {
      ok: response.ok,
      hasUser: typeof body?.email === 'string',
      hasTeam: typeof body?.team?.id === 'string',
    };
  });
  expect(session).toEqual({ ok: true, hasUser: true, hasTeam: true });
}

async function expectNoPageOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(
    dimensions.clientWidth + 1,
  );
}

async function assertNarrowPipelinesLayout(page: Page) {
  const heading = page.getByRole('heading', { name: 'Pipelines', exact: true });
  const refresh = page.getByRole('button', { name: 'Refresh pipelines' });
  const create = page.getByRole('button', { name: 'Create pipeline' });
  const boxes = await Promise.all([
    heading.boundingBox(),
    refresh.boundingBox(),
    create.boundingBox(),
  ]);
  expect(boxes.every(box => box != null)).toBe(true);
  const [headingBox, refreshBox, createBox] = boxes;
  if (headingBox == null || refreshBox == null || createBox == null) return;

  for (const { action, name } of [
    { action: refresh, name: 'Refresh pipelines' },
    { action: create, name: 'Create pipeline' },
  ]) {
    await expect(action).toBeVisible();
    await expect(action).toHaveAccessibleName(name);
    await expect(action).toHaveAttribute('title', name);
  }
  for (const box of [refreshBox, createBox]) {
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(24);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  expect(headingBox.x + headingBox.width).toBeLessThanOrEqual(refreshBox.x);
  expect(refreshBox.x + refreshBox.width).toBeLessThanOrEqual(createBox.x);

  const saved = page.getByRole('region', { name: 'Saved pipelines' });
  await expect(
    saved.getByRole('columnheader', { name: 'Destination' }),
  ).toHaveCount(0);
  await expect(saved.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(saved.getByText('Draft', { exact: true })).toBeVisible();
  const savedGeometry = await saved.evaluate(element => {
    const stateLabels = [...element.querySelectorAll('*')].filter(node =>
      ['Enabled', 'Draft'].includes(node.textContent?.trim() ?? ''),
    );
    return {
      horizontalScrollers: [
        ...element.querySelectorAll<HTMLElement>('*'),
      ].filter(node => {
        const overflowX = getComputedStyle(node).overflowX;
        return (
          (overflowX === 'auto' || overflowX === 'scroll') &&
          node.scrollWidth > node.clientWidth + 1
        );
      }).length,
      clippedStateLabels: stateLabels.filter(node => {
        if (!(node instanceof HTMLElement)) return true;
        return node.scrollWidth > node.clientWidth + 1;
      }).length,
    };
  });
  expect(savedGeometry).toEqual({
    horizontalScrollers: 0,
    clippedStateLabels: 0,
  });
}

async function assertDesktopSavedPipelinesLayout(page: Page) {
  const saved = page.getByRole('region', { name: 'Saved pipelines' });
  await expect(saved.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(saved.getByText('Draft', { exact: true })).toBeVisible();
  const geometry = await saved.evaluate(element => {
    const stateLabels = [...element.querySelectorAll('*')].filter(node =>
      ['Enabled', 'Draft'].includes(node.textContent?.trim() ?? ''),
    );
    const table = element.querySelector('table');
    if (table == null) throw new Error('Desktop saved pipelines table missing');
    return {
      clippedStateLabels: stateLabels.filter(node => {
        if (!(node instanceof HTMLElement)) return true;
        const box = node.getBoundingClientRect();
        return (
          node.scrollWidth > node.clientWidth + 1 ||
          box.left < 0 ||
          box.right > document.documentElement.clientWidth + 1
        );
      }).length,
      horizontalScrollers: [
        ...element.querySelectorAll<HTMLElement>('*'),
      ].filter(node => {
        const overflowX = getComputedStyle(node).overflowX;
        return (
          (overflowX === 'auto' || overflowX === 'scroll') &&
          node.scrollWidth > node.clientWidth + 1
        );
      }).length,
      tableOverflow: table.scrollWidth > table.clientWidth + 1,
    };
  });
  expect(geometry).toEqual({
    clippedStateLabels: 0,
    horizontalScrollers: 0,
    tableOverflow: false,
  });
}

async function assertCanariesAbsent(page: Page) {
  const content = await page.content();
  for (const canary of [
    SECRET_CANARY,
    RUNTIME_CANARY,
    TEAM_CANARY,
    PROVENANCE_CANARY,
  ]) {
    expect(content).not.toContain(canary);
  }
  const storage = await page.evaluate(() => ({
    local: JSON.stringify(localStorage),
    session: JSON.stringify(sessionStorage),
  }));
  expect(`${storage.local}\n${storage.session}`).not.toContain(SECRET_CANARY);
  expect(`${storage.local}\n${storage.session}`).not.toContain(RUNTIME_CANARY);
  expect(`${storage.local}\n${storage.session}`).not.toContain(TEAM_CANARY);
  expect(`${storage.local}\n${storage.session}`).not.toContain(
    PROVENANCE_CANARY,
  );

  const cache = await page.evaluate(() => {
    type CacheLike = { getAll: () => Array<{ state?: unknown }> };
    type QueryClientLike = {
      getMutationCache: () => CacheLike;
      getQueryCache: () => CacheLike;
    };
    type FiberLike = object;
    const isFiber = (value: unknown): value is FiberLike =>
      value != null && typeof value === 'object';
    const isQueryClient = (value: unknown): value is QueryClientLike =>
      value != null &&
      typeof value === 'object' &&
      typeof Reflect.get(value, 'getQueryCache') === 'function' &&
      typeof Reflect.get(value, 'getMutationCache') === 'function';
    const container = document.querySelector('#__next');
    if (container == null) throw new Error('Next.js application root missing');
    const rootKey = Object.keys(container).find(key =>
      key.startsWith('__reactContainer$'),
    );
    if (rootKey == null) throw new Error('React root fiber missing');
    const root = Reflect.get(container, rootKey);
    if (!isFiber(root)) throw new Error('React root fiber is invalid');

    const stack: FiberLike[] = [root];
    const clients = new Set<QueryClientLike>();
    while (stack.length > 0) {
      const fiber = stack.pop();
      if (fiber == null) continue;
      const child = Reflect.get(fiber, 'child');
      const sibling = Reflect.get(fiber, 'sibling');
      if (isFiber(child)) stack.push(child);
      if (isFiber(sibling)) stack.push(sibling);
      const props = Reflect.get(fiber, 'memoizedProps');
      if (props != null && typeof props === 'object') {
        const client = Reflect.get(props, 'client');
        if (isQueryClient(client)) clients.add(client);
      }
    }
    if (clients.size === 0) throw new Error('TanStack Query client missing');
    return JSON.stringify(
      [...clients].flatMap(client => [
        ...client
          .getQueryCache()
          .getAll()
          .map(query => query.state),
        ...client
          .getMutationCache()
          .getAll()
          .map(mutation => mutation.state),
      ]),
    );
  });
  for (const canary of [
    SECRET_CANARY,
    RUNTIME_CANARY,
    TEAM_CANARY,
    PROVENANCE_CANARY,
  ]) {
    expect(cache).not.toContain(canary);
  }
}

const assertInterceptionScope = (
  routeState: Awaited<ReturnType<typeof installRoutes>>,
) => {
  const observed = routeState.getInterceptions();
  expect(observed.length).toBeGreaterThan(0);
  for (const request of observed)
    expect(INTERCEPTION_CONTRACT).toContain(request);
  expect(observed).not.toContain('GET /api/me');
};

async function capture(page: Page, fileName: string, fullPage = true) {
  await assertCanariesAbsent(page);
  await expectNoPageOverflow(page);
  const screenshotPath = path.join(EVIDENCE_DIR, fileName);
  await page.screenshot({
    path: screenshotPath,
    fullPage,
    animations: 'disabled',
  });
  for (const canary of [SECRET_CANARY, RUNTIME_CANARY, TEAM_CANARY]) {
    expect(fs.readFileSync(screenshotPath).includes(Buffer.from(canary))).toBe(
      false,
    );
  }
}

async function runAccessibilityAudit(page: Page, root: string) {
  const axePath = require.resolve('axe-core/axe.min.js');
  await page.addScriptTag({ content: fs.readFileSync(axePath, 'utf8') });
  const violations = await page.evaluate(async selector => {
    const target = document.querySelector(selector);
    if (target == null)
      throw new Error(`Accessibility root missing: ${selector}`);
    const result = await window.axe.run(target, {
      runOnly: {
        type: 'tag',
        values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'],
      },
    });
    return result.violations.map(violation => ({
      id: violation.id,
      impact: violation.impact,
      targets: violation.nodes.flatMap(node => node.target),
    }));
  }, root);
  expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
}

test.describe.serial(
  'ClickSec multi-destination delivery operator UI',
  { tag: ['@full-stack', '@pipelines', '@fleet'] },
  () => {
    test.beforeAll(() => fs.mkdirSync(EVIDENCE_DIR, { recursive: true }));

    test.beforeEach(async ({ page }) => {
      await applyLightMode(page);
      await page.setViewportSize({ width: 1440, height: 1000 });
    });

    test('reconciles one failing peer, sampled ages, drain-required reset, and version recovery through real shell actions', async ({
      page,
    }) => {
      const routeState = await installRoutes(page, [
        'drain',
        'version',
        'success',
      ]);
      await page.goto('/pipelines?evidence=07b07-delivery');
      await verifyRealSession(page);
      await expect(page).toHaveURL(/\/pipelines\?evidence=07b07-delivery$/u);
      await expect(
        page.getByRole('heading', { name: 'Pipelines', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('Overall availability: Failing'),
      ).toBeVisible();
      await expect(page.getByText('2 terminal failures')).toBeVisible();
      await expect(page.getByText('4 proven enqueue drops')).toBeVisible();
      await expect(
        page.getByText('Lower bound', { exact: true }),
      ).toBeVisible();
      await expect(page.getByText('Stale', { exact: true })).toHaveCount(2);
      await expect(page.getByText('Not observed')).not.toHaveCount(0);
      await expect(
        page.getByText(/15-second sampling precision/u),
      ).toBeVisible();
      await expect(page.getByText(/not event latency/u)).toBeVisible();
      await expect(page.getByText(/No generic payload DLQ/u)).toBeVisible();
      await expect(
        page.getByRole('columnheader', {
          name: 'Replay and deduplication',
        }),
      ).toBeVisible();
      await expect(
        page.getByText(
          'Replay/dedup not implemented in Phase 7b — planned for Phase 8',
        ),
      ).toHaveCount(5);
      await expect(
        page.getByText('Observed at: 2026-08-31T22:01:15.000Z'),
      ).not.toHaveCount(0);
      await expect(page.getByTestId('delivery-destination-row')).toHaveCount(5);
      await assertDesktopSavedPipelinesLayout(page);
      await capture(page, SCREENSHOTS.desktop);

      const name = page.getByLabel('Pipeline name');
      await name.fill('Security fanout reviewed');
      await page.getByLabel('Enabled for delivery').uncheck();
      const save = page.getByRole('button', { name: 'Save draft' });
      await save.focus();
      await page.keyboard.press('Enter');
      const drainRequired = page.getByRole('alert', {
        name: 'This change was not saved',
      });
      await expect(drainRequired).toBeFocused();
      await expect(drainRequired).toContainText(
        'This pipeline is on, so its collectors may still hold events waiting to be sent, and this change could lose them.',
      );
      await expect(name).toHaveValue('Security fanout reviewed');
      await expect(page.getByLabel('Enabled for delivery')).not.toBeChecked();
      await expect(save).toBeDisabled();
      await expect(
        page.getByRole('button', { name: /force|override/iu }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Refresh delivery evidence' }),
      ).toHaveCount(0);
      await capture(page, SCREENSHOTS.drainRequired);

      await page
        .getByRole('button', { name: 'Go back to the saved pipeline' })
        .click();
      await expect(drainRequired).toHaveCount(0);
      await expect(name).toHaveValue('Security fanout');
      await expect(page.getByLabel('Enabled for delivery')).toBeChecked();
      await expect(name).toBeFocused();
      await expect(save).toBeEnabled();
      await name.fill('Security fanout reviewed');
      await page.getByRole('button', { name: 'Save draft' }).click();
      const conflict = page.getByRole('alert', {
        name: 'Draft version conflict',
      });
      await expect(conflict).toBeFocused();
      await expect(name).toHaveValue('Security fanout reviewed');
      await page.getByRole('button', { name: 'Review latest version' }).click();
      const reconfirm = page.getByRole('button', {
        name: 'Reconfirm save against version 4',
      });
      await reconfirm.focus();
      await page.keyboard.press('Enter');
      await expect.poll(routeState.getSaveAttempts).toBe(3);

      await page.setViewportSize({ width: 390, height: 844 });
      await expectNoPageOverflow(page);
      await assertNarrowPipelinesLayout(page);
      await runAccessibilityAudit(page, '[data-testid="pipelines-page"]');
      await capture(page, SCREENSHOTS.narrow);
      assertInterceptionScope(routeState);
    });

    test('shows Fleet Health lower-bound truth on the existing route at narrow width', async ({
      page,
    }) => {
      const routeState = await installRoutes(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/fleet/health?evidence=07b07-fleet');
      await verifyRealSession(page);
      await expect(
        page.getByRole('heading', { name: 'Sampled delivery backlog age' }),
      ).toBeVisible();
      await expect(
        page.getByText('At least 45 seconds', { exact: false }),
      ).toBeVisible();
      await expect(page.getByText('Partial delivery telemetry')).toBeVisible();
      await expect(
        page.getByText(/15-second sampling precision/u),
      ).toBeVisible();
      await expect(
        page.getByText('Observed at: 2026-08-31T22:01:15.000Z'),
      ).toBeVisible();
      await expectNoPageOverflow(page);
      await runAccessibilityAudit(page, '[data-testid="fleet-health-page"]');
      await capture(page, SCREENSHOTS.fleet);
      assertInterceptionScope(routeState);
    });

    test('keeps a managed secret write-only and exercises real bundle download and upload controls', async ({
      page,
    }) => {
      const routeState = await installRoutes(page);
      await page.goto('/pipelines?evidence=07b07-transfer');
      await verifyRealSession(page);
      await page.getByRole('button', { name: 'Promote' }).click();
      await page.getByLabel('Secret name').fill('HEC token');
      const secret = page.getByLabel('Secret value');
      await expect(secret).toHaveAttribute('type', 'password');
      await secret.fill(SECRET_CANARY);
      await page.getByRole('button', { name: 'Store managed secret' }).click();
      await expect(secret).toHaveValue('');

      await page
        .getByLabel('Target deployment ID')
        .fill('00000000-0000-4000-8000-00000000007b');
      await page.getByLabel('Target age recipient').fill('age1opaqueRecipient');
      await page
        .getByRole('textbox', {
          name: 'Target recipient fingerprint',
          exact: true,
        })
        .fill(`sha256:${'r'.repeat(43)}`);
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Export bundle' }).click();
      const download = await downloadPromise;
      const chunks: Buffer[] = [];
      const stream = await download.createReadStream();
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks)).toEqual(OPAQUE_BUNDLE);

      const upload = page.getByLabel('Opaque promotion bundle');
      await upload.setInputFiles({
        name: 'delivery-bundle.bin',
        mimeType: 'application/octet-stream',
        buffer: OPAQUE_BUNDLE,
      });
      await page.getByRole('button', { name: 'Dry run import' }).click();
      await expect(page.getByText('Admission ready')).toBeVisible();

      await assertCanariesAbsent(page);
      const canaryRequests = routeState.mutations.filter(item =>
        item.body.includes(SECRET_CANARY),
      );
      expect(canaryRequests).toHaveLength(1);
      expect(canaryRequests[0].method).toBe('POST');
      expect(canaryRequests[0].path).toBe('/api/pipelines/secrets');
      await capture(page, SCREENSHOTS.transfer);
      assertInterceptionScope(routeState);
    });
  },
);
