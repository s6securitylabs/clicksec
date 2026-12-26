import fs from 'node:fs';
import path from 'node:path';
import type { Page, Request, Route } from '@playwright/test';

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

const PRIMARY_AGENT_UID = '00000000000000000000000000000001';
const SECOND_PAGE_AGENT_UID = '00000000000000000000000000000009';
const EPHEMERAL_TEST_VALUE = '[test-only ephemeral value]';
const EVIDENCE_DIR = path.resolve(
  __dirname,
  '../../test-results/pictures/fleet',
);

const SCREENSHOTS = {
  fleetWide: '01-fleet-wide-populated-light.png',
  fleetCompact: '02-fleet-compact-drawer-focus-light.png',
  fleetEmpty: '03-fleet-empty-light.png',
  fleetLoading: '04-fleet-loading-light.png',
  fleetError: '05-fleet-error-light.png',
  fleetPartial: '06-fleet-partial-stale-light.png',
  fleetLong: '07-fleet-long-content-light.png',
  fleetConflict: '08-fleet-409-recovery-light.png',
  healthWide: '09-fleet-health-wide-populated-light.png',
  healthCompact: '10-fleet-health-compact-partial-missing-light.png',
  healthDark: '11-fleet-health-wide-populated-dark.png',
} as const;

const fleetConfig = {
  _id: '507f1f77bcf86cd799439021',
  team: '507f1f77bcf86cd799439011',
  schemaVersion: 1,
  version: 5,
  content: {
    image: {
      repository: 'registry.example/clicksec/collector',
      digest: `sha256:${'a'.repeat(64)}`,
      expectedServiceVersion: '0.121.0-clicksec.3',
    },
  },
  lastKnownGoodVersion: 4,
  activeRollout: {
    selector: { role: 'edge', labels: { region: 'us-east-1' } },
    fromVersion: 4,
    toVersion: 5,
    createdBy: '507f1f77bcf86cd799439012',
    at: '2026-08-29T11:50:00.000Z',
  },
};

type FleetState =
  | 'populated'
  | 'empty'
  | 'loading'
  | 'error'
  | 'partial'
  | 'long';

const agents = [
  {
    instanceUid: PRIMARY_AGENT_UID,
    role: 'edge',
    labels: { region: 'us-east-1', environment: 'production' },
    lastSeen: '2026-08-29T11:59:00.000Z',
    freshness: 'fresh',
    remoteConfigStatus: { status: 'APPLIED' },
    offeredHash: 'offered-hash-5-a1b2c3d4',
    reportedHash: 'reported-hash-5-a1b2c3d4',
    configVersion: 5,
    drift: 'in-sync',
    rollout: 'applied',
    sequenceNum: 12,
    componentInventoryHash: 'inventory-a1b2c3d4',
    hasComponentInventory: true,
  },
  {
    instanceUid: '00000000000000000000000000000002',
    role: 'gateway',
    labels: { region: 'us-east-1', zone: 'az-b' },
    lastSeen: '2026-08-29T11:58:20.000Z',
    freshness: 'fresh',
    remoteConfigStatus: { status: 'APPLYING' },
    offeredHash: 'offered-hash-5-b2c3d4e5',
    reportedHash: 'reported-hash-4-b2c3d4e5',
    configVersion: 4,
    drift: 'converging',
    rollout: 'applying',
    sequenceNum: 13,
    componentInventoryHash: 'inventory-b2c3d4e5',
    hasComponentInventory: true,
  },
  {
    instanceUid: '00000000000000000000000000000003',
    role: 'edge',
    labels: { region: 'eu-west-1', environment: 'production' },
    lastSeen: '2026-08-29T11:57:00.000Z',
    freshness: 'fresh',
    remoteConfigStatus: {
      status: 'FAILED',
      errorMessage: 'Collector rejected the remote configuration.',
    },
    offeredHash: 'offered-hash-5-c3d4e5f6',
    reportedHash: 'reported-hash-3-c3d4e5f6',
    configVersion: 3,
    drift: 'drifted',
    rollout: 'failed',
    sequenceNum: 7,
    hasComponentInventory: false,
  },
  {
    instanceUid: '00000000000000000000000000000004',
    role: 'edge',
    labels: { region: 'ap-southeast-2', environment: 'staging' },
    lastSeen: '2026-08-29T10:40:00.000Z',
    freshness: 'stale',
    offeredHash: 'offered-hash-5-d4e5f6a7',
    drift: 'unknown',
    rollout: 'stale',
    sequenceNum: 2,
    hasComponentInventory: false,
    lastPipelineRefusal: {
      reason: 'inventory_stale',
      at: '2026-08-29T10:40:00.000Z',
    },
  },
  {
    instanceUid: '00000000000000000000000000000005',
    role: 'gateway',
    labels: { region: 'eu-central-1' },
    lastSeen: '2026-08-29T11:56:00.000Z',
    freshness: 'fresh',
    remoteConfigStatus: { status: 'UNSET' },
    drift: 'unknown',
    rollout: 'pending',
    sequenceNum: 1,
    hasComponentInventory: false,
  },
];

const longAgent = {
  ...agents[2],
  instanceUid: 'ffffffffffffffffffffffffffffffff',
  labels: {
    'security.operations.example/collector-deployment-environment':
      'production-europe-west-extremely-long-customer-controlled-value',
  },
  remoteConfigStatus: {
    status: 'FAILED',
    errorMessage:
      'The collector reported a deliberately long configuration error that must remain readable without widening the product page or hiding recovery evidence from an operator.',
  },
  reportedHash: `sha256:${'b'.repeat(64)}`,
};

const summary = {
  status: 'degraded',
  asOf: '2026-08-29T12:00:00.000Z',
  totalAgents: 8,
  drift: { 'in-sync': 2, converging: 2, drifted: 2, unknown: 2 },
  rollout: {
    pending: 2,
    offered: 1,
    applying: 1,
    applied: 2,
    failed: 1,
    stale: 1,
  },
  remoteConfigStatuses: {
    UNSET: 1,
    APPLIED: 2,
    APPLYING: 1,
    FAILED: 2,
    unknown: 2,
  },
  freshness: { fresh: 7, stale: 1 },
  configVersions: { '5': 2, '4': 2, '3': 1, unknown: 3 },
  agentVersions: {
    '0.121.0-clicksec.3': 3,
    '0.120.0-clicksec.2': 2,
    unknown: 3,
  },
  topology: { status: 'configured', roles: { edge: 5, gateway: 2 } },
  continuousBacklogAge: {
    basis: 'sampled-continuously-positive-queue-run',
    status: 'unknown',
    ageSeconds: null,
    lowerBound: false,
    observedAt: null,
    window: {
      start: '2026-08-29T11:00:00.000Z',
      end: '2026-08-29T12:00:00.000Z',
      sampleIntervalSeconds: 60,
    },
    precisionSeconds: 60,
    reason: 'missing-series',
  },
  deliveryTelemetry: { status: 'not-observed', unknown: true },
};

const emptySummary = {
  ...summary,
  status: 'unknown',
  totalAgents: 0,
  drift: { 'in-sync': 0, converging: 0, drifted: 0, unknown: 0 },
  rollout: {
    pending: 0,
    offered: 0,
    applying: 0,
    applied: 0,
    failed: 0,
    stale: 0,
  },
  remoteConfigStatuses: {
    UNSET: 0,
    APPLIED: 0,
    APPLYING: 0,
    FAILED: 0,
    unknown: 0,
  },
  freshness: { fresh: 0, stale: 0 },
  configVersions: {},
  agentVersions: {},
  topology: { status: 'configured', roles: { edge: 0, gateway: 0 } },
};

const rolloutStatus = {
  aggregate: 'partial',
  counts: summary.rollout,
  totalTargets: 7,
  agents: [
    {
      instanceUid: PRIMARY_AGENT_UID,
      lastSeen: '2026-08-29T11:59:00.000Z',
      status: 'applied',
      upgrade: {
        state: 'upgraded',
        upgraded: true,
        identity: {
          instanceUid: PRIMARY_AGENT_UID,
          sameInstance: true,
          reEnrolled: true,
        },
        version: {
          expected: '0.121.0-clicksec.3',
          reported: '0.121.0-clicksec.3',
          state: 'expected',
        },
        config: { expectedVersion: 5, reportedVersion: 5, state: 'applied' },
        rollout: { drift: 'in-sync', rollout: 'applied' },
      },
    },
  ],
  truncated: false,
  activeRollout: fleetConfig.activeRollout,
  completed: false,
};

async function applyColorMode(page: Page, colorMode: 'light' | 'dark') {
  await page.addInitScript(mode => {
    localStorage.setItem(
      'hdx-user-preferences',
      JSON.stringify({
        isUTC: true,
        timeFormat: '24h',
        colorMode: mode,
        font: 'Inter',
      }),
    );
  }, colorMode);
}

async function installFleetStateRoutes(page: Page, state: FleetState) {
  const isLoading = state === 'loading';
  const delayed = async (route: Route) => {
    await new Promise(resolve => setTimeout(resolve, 15_000));
    await route.fulfill({ json: { data: [], page: { nextCursor: null } } });
  };

  await page.route('**/api/agents/summary', async route => {
    if (isLoading) return delayed(route);
    if (state === 'error' || state === 'partial') {
      return route.fulfill({
        status: 500,
        json: { error: 'Deterministic fleet summary failure' },
      });
    }
    return route.fulfill({ json: state === 'empty' ? emptySummary : summary });
  });
  await page.route('**/api/agents?**', async route => {
    if (isLoading) return delayed(route);
    if (state === 'error') {
      return route.fulfill({
        status: 503,
        json: { error: 'Deterministic fleet inventory failure' },
      });
    }
    if (state === 'empty') {
      return route.fulfill({ json: { data: [], page: { nextCursor: null } } });
    }
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor != null) {
      return route.fulfill({
        json: {
          data: [{ ...agents[0], instanceUid: SECOND_PAGE_AGENT_UID }],
          page: { nextCursor: null },
        },
      });
    }
    return route.fulfill({
      json: {
        data: state === 'long' ? [longAgent, ...agents] : agents,
        page: { nextCursor: 'opaque-page-two' },
      },
    });
  });
  await page.route('**/api/fleet-config/history**', route =>
    route.fulfill({
      json: {
        data: [
          {
            _id: '507f1f77bcf86cd799439031',
            version: 5,
            actor: {
              userId: '507f1f77bcf86cd799439012',
              email: 'operator@example.invalid',
            },
            at: '2026-08-29T11:45:00.000Z',
            before: {},
            after: fleetConfig.content,
            reason: 'Canary reference image rollout',
          },
        ],
      },
    }),
  );
  await page.route('**/api/fleet-config/rollouts/status**', route =>
    route.fulfill({ json: rolloutStatus }),
  );
  await page.route('**/api/fleet-config/rollouts/preview**', async route => {
    const body = route.request().postDataJSON();
    await route.fulfill({
      json: {
        selector: body.selector,
        toVersion: body.toVersion,
        targetCount: state === 'empty' ? 0 : 7,
        imageIntent: fleetConfig.content.image,
        targets: [],
        truncated: false,
      },
    });
  });
  await page.route('**/api/fleet-config/rollouts', route =>
    route.fulfill({ status: 201, json: fleetConfig }),
  );
  await page.route('**/api/fleet-config/rollbacks', route =>
    route.fulfill({ status: 201, json: fleetConfig }),
  );
  await page.route('**/api/fleet-config', route => {
    if (isLoading) return delayed(route);
    if (route.request().method() === 'PUT') {
      return route.fulfill({ json: { ...fleetConfig, version: 6 } });
    }
    return route.fulfill({ json: fleetConfig });
  });
  await page.route('**/api/team/enrollment-tokens**', route => {
    if (route.request().method() === 'POST') {
      return route.fulfill({
        status: 201,
        json: {
          id: '507f1f77bcf86cd799439041',
          token: EPHEMERAL_TEST_VALUE,
          prefix: 'test-only',
          instanceUid: PRIMARY_AGENT_UID,
          role: 'edge',
          expiresAt: '2026-08-29T13:00:00.000Z',
        },
      });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.route('**/api/team/apiKey', route =>
    route.fulfill({ json: { newApiKey: EPHEMERAL_TEST_VALUE } }),
  );
}

type ChartMode = 'populated' | 'missing' | 'overflow';

async function installMetricRoutes(
  page: Page,
  mode: ChartMode,
  metricQueryBodies: string[],
) {
  await page.route('**/api/clickhouse-proxy**', async route => {
    const body = route.request().postData() ?? '';
    // The query builder parameterizes metric names in the request URL on some
    // paths and leaves them in the SQL body on others. Match and retain both
    // so deterministic chart interception follows the real browser request.
    const requestData = `${route.request().url()}\n${body}`;
    if (!requestData.includes('otelcol_')) return route.fallback();
    metricQueryBodies.push(requestData);
    const meta = [
      { name: 'value', type: 'Float64' },
      { name: 'collector', type: 'String' },
      { name: '__hdx_time_bucket', type: 'DateTime64(3)' },
    ];
    if (mode === 'missing') {
      return route.fulfill({ json: { data: [], meta, rows: 0 } });
    }

    const metric =
      body.match(/otelcol_(?:receiver|exporter)_[a-z_]+/)?.[0] ??
      'otelcol_metric';
    const base = metric.includes('failed')
      ? 2
      : metric.includes('capacity')
        ? 100
        : metric.includes('queue_size')
          ? 34
          : 72;
    const collectors =
      mode === 'overflow'
        ? Array.from(
            { length: 6 },
            (_, index) => `overflow-collector-${index + 1}`,
          )
        : ['edge-us-east-1', 'gateway-us-east-1'];
    const data = [0, 1, 2, 3, 4].flatMap((step, index) =>
      collectors.map((collector, collectorIndex) => ({
        value: base + step * (collectorIndex + 1) + (index % 2) * 4,
        collector,
        __hdx_time_bucket: `2026-08-29T11:${String(step * 12).padStart(2, '0')}:00.000Z`,
      })),
    );
    return route.fulfill({
      json: {
        data,
        meta,
        rows: data.length,
      },
    });
  });
}

async function verifyRealSession(page: Page) {
  const session = await page.evaluate(async () => {
    const response = await fetch('/api/me', { credentials: 'include' });
    const body = response.ok ? await response.json() : null;
    return {
      ok: response.ok,
      hasUser:
        body != null &&
        typeof body === 'object' &&
        typeof body.email === 'string',
      hasTeam:
        body != null &&
        typeof body === 'object' &&
        typeof body.team?.id === 'string',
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

async function capture(page: Page, fileName: string, fullPage = true) {
  await expect(page.getByText(EPHEMERAL_TEST_VALUE)).toHaveCount(0);
  expect(await page.content()).not.toContain(EPHEMERAL_TEST_VALUE);
  await expectNoPageOverflow(page);
  await page.screenshot({
    path: path.join(EVIDENCE_DIR, fileName),
    fullPage,
    animations: 'disabled',
  });
}

async function runAccessibilityAudit(page: Page, root: string) {
  const axePath = require.resolve('axe-core/axe.min.js');
  await page.addScriptTag({ content: fs.readFileSync(axePath, 'utf8') });
  const violations = await page.evaluate(async selector => {
    const target = document.querySelector(selector);
    if (target == null)
      throw new Error(`Accessibility root not found: ${selector}`);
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
  'Fleet direct product routes',
  { tag: ['@full-stack', '@fleet'] },
  () => {
    test.beforeAll(() => fs.mkdirSync(EVIDENCE_DIR, { recursive: true }));

    test.beforeEach(async ({ page }) => {
      await applyColorMode(page, 'light');
      await page.setViewportSize({ width: 1440, height: 1000 });
      await installFleetStateRoutes(page, 'populated');
    });

    test('uses the real session, direct routes, server pagination, and keyboard drawer focus', async ({
      page,
    }) => {
      await page.goto('/fleet?evidence=wide-populated');
      await verifyRealSession(page);
      await expect(page).toHaveURL(/\/fleet\?evidence=wide-populated$/);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Fleet' }),
      ).toBeVisible();
      await expect(
        page.getByRole('table', { name: 'Fleet agents' }),
      ).toBeVisible();
      await expect(page.getByText('4 → 5')).toBeVisible();
      await capture(page, SCREENSHOTS.fleetWide);

      const details = page.getByRole('button', {
        name: `View details for ${PRIMARY_AGENT_UID}`,
      });
      await details.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog')).toHaveAccessibleName(
        `Agent ${PRIMARY_AGENT_UID}`,
      );

      await page.setViewportSize({ width: 768, height: 900 });
      const close = page.getByRole('button', { name: 'Close agent details' });
      await close.focus();
      const focusStyle = await close.evaluate(element => {
        const style = getComputedStyle(element);
        return {
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          boxShadow: style.boxShadow,
        };
      });
      expect(
        focusStyle.outlineStyle !== 'none' || focusStyle.boxShadow !== 'none',
      ).toBe(true);
      await capture(page, SCREENSHOTS.fleetCompact, false);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toBeHidden();
      await expect(details).toBeFocused();

      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(
        page.getByRole('button', { name: 'Next page' }),
      ).toBeEnabled();
      await page.getByRole('button', { name: 'Next page' }).click();
      await expect(page.getByText(SECOND_PAGE_AGENT_UID)).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Previous page' }),
      ).toBeEnabled();

      await page.getByTestId('nav-link-fleet-health').click();
      await expect(page).toHaveURL(/\/fleet\/health/);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Fleet Health' }),
      ).toBeAttached();
    });

    test('refetches once after 409, preserves reason, and captures recovery', async ({
      page,
    }) => {
      let startAttempts = 0;
      await page.route('**/api/fleet-config/rollouts', route => {
        startAttempts += 1;
        return route.fulfill({
          status: 409,
          json: { error: 'version conflict' },
        });
      });
      await page.goto('/fleet?evidence=version-conflict');
      await page
        .getByRole('textbox', { name: 'Reason', exact: true })
        .fill('Review-safe canary');
      await page.getByRole('button', { name: 'Preview rollout' }).click();
      await expect(page.getByText('7 agents affected')).toBeVisible();
      await page.getByRole('button', { name: 'Start rollout' }).click();
      await page
        .getByRole('button', { name: 'Confirm start for 7 agents' })
        .click();

      await expect(page.getByText(/fleet config changed/i)).toBeVisible();
      await expect(
        page.getByRole('textbox', { name: 'Reason', exact: true }),
      ).toHaveValue('Review-safe canary');
      expect(startAttempts).toBe(1);
      await capture(page, SCREENSHOTS.fleetConflict);
    });

    test('keeps OCSF out of payloads and one-time secrets out of requests, storage, and evidence', async ({
      page,
    }) => {
      const requestBodies: string[] = [];
      page.on('request', request => {
        const url = new URL(request.url());
        if (request.method() !== 'GET' && url.pathname.startsWith('/api/'))
          requestBodies.push(request.postData() ?? '');
      });
      await page.goto('/fleet?format=ocsf&evidence=secret-safety');
      await expect(page.getByRole('checkbox', { name: 'OCSF' })).toBeDisabled();
      await expect(
        page.getByText(
          'Exact event latency is not measured; sampled backlog age is available in Fleet Health',
        ),
      ).toBeVisible();

      await page
        .getByRole('button', { name: 'Rotate ingestion credential' })
        .click();
      await page
        .getByRole('button', { name: 'Confirm credential rotation' })
        .click();
      await expect(page.getByText(EPHEMERAL_TEST_VALUE)).toBeVisible();
      await page.getByRole('button', { name: 'Dismiss secret' }).click();
      await expect(page.getByText(EPHEMERAL_TEST_VALUE)).toBeHidden();

      const browserStorage = await page.evaluate(() => ({
        local: JSON.stringify(localStorage),
        session: JSON.stringify(sessionStorage),
      }));
      expect(browserStorage.local).not.toContain(EPHEMERAL_TEST_VALUE);
      expect(browserStorage.session).not.toContain(EPHEMERAL_TEST_VALUE);
      expect(requestBodies.join('\n')).not.toContain(EPHEMERAL_TEST_VALUE);
      expect(requestBodies.join('\n').toLowerCase()).not.toContain('ocsf');
    });

    test('captures the deterministic Fleet empty state', async ({ page }) => {
      await installFleetStateRoutes(page, 'empty');
      await page.goto('/fleet?evidence=empty');
      const emptyState = page.getByText('No enrolled agents');
      await expect(emptyState).toBeVisible();
      await expect(page.getByText('0 of 0')).toBeVisible();
      await emptyState.scrollIntoViewIfNeeded();
      await capture(page, SCREENSHOTS.fleetEmpty, false);
    });

    test('captures the deterministic Fleet loading state', async ({ page }) => {
      await installFleetStateRoutes(page, 'loading');
      await page.goto('/fleet?evidence=loading');
      await expect(page.getByLabel('Loading Enrolled agents')).toBeVisible();
      await expect(page.getByLabel('Loading fleet').first()).toBeVisible();
      await capture(page, SCREENSHOTS.fleetLoading);
    });

    test('captures the deterministic Fleet error state', async ({ page }) => {
      await installFleetStateRoutes(page, 'error');
      await page.goto('/fleet?evidence=error');
      await expect(page.getByText('Fleet data unavailable')).toBeVisible({
        timeout: 15_000,
      });
      const retry = page.getByRole('button', { name: 'Retry' });
      await expect(retry).toBeVisible();
      await retry.scrollIntoViewIfNeeded();
      await capture(page, SCREENSHOTS.fleetError, false);
    });

    test('captures deterministic partial and stale Fleet truth', async ({
      page,
    }) => {
      await installFleetStateRoutes(page, 'partial');
      await page.goto('/fleet?evidence=partial-stale');
      await expect(page.getByText('Partial fleet data')).toBeVisible({
        timeout: 15_000,
      });
      const staleIndicators = page.getByText('Stale', { exact: true });
      await expect(staleIndicators).toHaveCount(2);
      await expect(staleIndicators.first()).toBeVisible();
      await capture(page, SCREENSHOTS.fleetPartial);
    });

    test('keeps long values available inside the table scroll region', async ({
      page,
    }) => {
      await installFleetStateRoutes(page, 'long');
      await page.setViewportSize({ width: 768, height: 1000 });
      await page.goto('/fleet?evidence=long-content');
      await expect(page.getByText(longAgent.instanceUid)).toBeVisible();
      const tableRegion = page.getByRole('region', {
        name: 'Scrollable fleet agents table',
      });
      const tableViewport = tableRegion.locator('.mantine-ScrollArea-viewport');
      expect(
        await tableViewport.evaluate(element => element.scrollWidth),
      ).toBeGreaterThan(
        await tableViewport.evaluate(element => element.clientWidth),
      );
      await capture(page, SCREENSHOTS.fleetLong);
    });

    test('runs real metric query bodies and captures populated Fleet Health', async ({
      page,
    }) => {
      const metricQueryBodies: string[] = [];
      const chartRequests: Request[] = [];
      await installMetricRoutes(page, 'populated', metricQueryBodies);
      page.on('request', request => {
        if (request.url().includes('/api/clickhouse-proxy'))
          chartRequests.push(request);
      });
      await page.goto(
        '/fleet/health?metricSource=E2E%20Metrics&tq=Past%201h&evidence=wide-populated',
      );
      await verifyRealSession(page);
      await expect(page.getByText('Configured, not measured')).toBeVisible();
      await expect(
        page.getByRole('heading', { name: 'Sampled delivery backlog age' }),
      ).toBeVisible();
      await expect(page.getByText('Accepted and sent telemetry')).toBeVisible();
      await expect(page.getByText('Exporter send failures')).toBeVisible();
      await expect(page.getByText('Exporter queue pressure')).toBeVisible();
      await expect
        .poll(() => metricQueryBodies.length, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(11);
      expect(chartRequests.length).toBeGreaterThanOrEqual(
        metricQueryBodies.length,
      );
      const requestData = metricQueryBodies.join('\n');
      expect(requestData).toContain('otelcol_receiver_accepted_log_records');
      expect(requestData).toContain('otelcol_exporter_send_failed_spans');
      expect(requestData).toContain('otelcol_exporter_queue_capacity');
      await runAccessibilityAudit(page, '[data-testid="fleet-health-page"]');
      await capture(page, SCREENSHOTS.healthWide);
    });

    test('captures compact partial and missing-metric truth', async ({
      page,
    }) => {
      const metricQueryBodies: string[] = [];
      await installFleetStateRoutes(page, 'partial');
      await installMetricRoutes(page, 'missing', metricQueryBodies);
      await page.setViewportSize({ width: 768, height: 1000 });
      await page.goto(
        '/fleet/health?metricSource=E2E%20Metrics&tq=Past%201h&evidence=partial-missing',
      );
      await expect(page.getByText('Partial data')).toBeVisible({
        timeout: 15_000,
      });
      await expect
        .poll(() => metricQueryBodies.length, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(11);
      await expect(
        page.getByText('Accepted and sent metrics not reported'),
      ).toBeVisible();
      await expect(
        page.getByText('Exporter failure metrics not reported'),
      ).toBeVisible();
      await expect(page.getByText('Queue metrics not reported')).toBeVisible();
      await capture(page, SCREENSHOTS.healthCompact);
    });

    test('captures representative ClickSec dark mode', async ({ page }) => {
      const metricQueryBodies: string[] = [];
      await applyColorMode(page, 'dark');
      await installMetricRoutes(page, 'populated', metricQueryBodies);
      await page.goto(
        '/fleet/health?metricSource=E2E%20Metrics&tq=Past%201h&evidence=dark',
      );
      await expect(page.locator('html')).toHaveAttribute(
        'data-mantine-color-scheme',
        'dark',
      );
      await expect
        .poll(() => metricQueryBodies.length, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(11);
      await capture(page, SCREENSHOTS.healthDark);
    });

    test('passes Fleet accessibility, 320px, and 200% reflow-equivalent assertions', async ({
      page,
    }) => {
      await page.goto('/fleet?evidence=reflow-audit');
      await expect(
        page.getByRole('table', { name: 'Fleet agents' }),
      ).toBeVisible();
      await expect(page.getByText(`As of ${summary.asOf}`)).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Preview rollout' }),
      ).toBeVisible();
      await runAccessibilityAudit(page, '[data-testid="fleet-page"]');

      await page.setViewportSize({ width: 320, height: 900 });
      await expectNoPageOverflow(page);
      await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();
      await expect(
        page.getByRole('region', { name: 'Scrollable fleet agents table' }),
      ).toBeVisible();

      // A 1280px display at 200% browser zoom exposes a 640 CSS-pixel layout
      // viewport. Testing that CSS viewport exercises the actual reflow rules
      // without relying on Chromium's non-reflowing pinch-scale emulation.
      await page.setViewportSize({ width: 640, height: 900 });
      await expectNoPageOverflow(page);
      await expect(page.getByText('Guarded operations')).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Preview rollout' }),
      ).toBeVisible();

      await applyColorMode(page, 'dark');
      await page.goto('/fleet?evidence=dark-accessibility-audit');
      await expect(page.locator('html')).toHaveAttribute(
        'data-mantine-color-scheme',
        'dark',
      );
      await runAccessibilityAudit(page, '[data-testid="fleet-page"]');

      const metricQueryBodies: string[] = [];
      await installMetricRoutes(page, 'overflow', metricQueryBodies);
      await page.goto(
        '/fleet/health?metricSource=E2E%20Metrics&tq=Past%201h&evidence=accessibility-audit',
      );
      await expect
        .poll(() => metricQueryBodies.length, { timeout: 30_000 })
        .toBeGreaterThanOrEqual(11);

      const timePicker = page.getByTestId('time-picker-input');
      await expect(timePicker).toHaveRole('combobox');
      await expect(timePicker).toHaveAccessibleName('Time range');
      await expect(timePicker).toHaveAttribute('aria-haspopup', 'dialog');
      await expect(timePicker).toHaveAttribute('aria-expanded', 'false');
      await timePicker.focus();
      await page.keyboard.press('ArrowDown');
      await expect(timePicker).toHaveAttribute('aria-expanded', 'true');
      await expect(timePicker).toHaveAttribute('aria-controls', /.+/);
      await expect(page.getByRole('dialog', { name: 'Past 1h' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(timePicker).toHaveAttribute('aria-expanded', 'false');
      await expect(timePicker).toBeFocused();

      const legendOverflow = page
        .getByRole('button', { name: /\+\d+ more/ })
        .first();
      await expect(legendOverflow).toHaveAccessibleName(/\+\d+ more/);
      await legendOverflow.focus();
      const legendFocusStyle = await legendOverflow.evaluate(element => {
        const style = getComputedStyle(element);
        return {
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          boxShadow: style.boxShadow,
        };
      });
      expect(
        legendFocusStyle.outlineStyle !== 'none' ||
          legendFocusStyle.boxShadow !== 'none',
      ).toBe(true);
      await page.keyboard.press('Enter');
      await expect(
        page.getByText('overflow-collector-6', { exact: false }).first(),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(legendOverflow).toBeFocused();

      await runAccessibilityAudit(page, '[data-testid="fleet-health-page"]');
    });
  },
);
