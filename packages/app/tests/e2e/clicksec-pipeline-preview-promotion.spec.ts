import { createHash } from 'node:crypto';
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

const PIPELINE_ID = '507f1f77bcf86cd799439011';
const CREATED_PIPELINE_ID = '507f1f77bcf86cd799439012';
const SECRET_CANARY = 'PIPELINE-SECRET-CANARY-7A06-E2E';
const OPAQUE_BUNDLE = Buffer.from([0, 255, 17, 99, 128, 4, 42, 10]);
const REPLACEMENT_BUNDLE = Buffer.from([0, 255, 17, 99, 128, 4, 42, 11]);
const WRONG_RECIPIENT_BUNDLE = Buffer.from([222, 173, 190, 239]);
const EVIDENCE_DIR = path.resolve(
  __dirname,
  '../../test-results/pictures/pipeline-preview-promotion',
);

const SCREENSHOTS = {
  workspace: '01-pipelines-wide-draft-light.png',
  previewMixed: '02-pipelines-narrow-preview-mixed-light.png',
  previewFailure: '03-pipelines-preview-failure-light.png',
  promotion: '04-pipelines-promotion-idempotent-light.png',
  rejection: '05-pipelines-promotion-rejection-light.png',
  historyConflict: '06-pipelines-history-409-light.png',
} as const;

const initialPipeline = {
  id: PIPELINE_ID,
  schemaVersion: 1,
  version: 3,
  name: 'Security events',
  enabled: false,
  target: { role: 'edge' },
  sources: [{ name: 'otlp-in', kind: 'otlp' }],
  processors: [{ preset: 'batch-memory' }],
  routes: [{ from: 'otlp-in', to: 'primary' }],
  destinations: [{ name: 'primary', kind: 'clickhouse-team' }],
  createdAt: '2026-08-30T10:00:00.000Z',
  updatedAt: '2026-08-30T11:00:00.000Z',
};

const preview = {
  schemaVersion: 1,
  definitionHash: 'a'.repeat(64),
  collectorVersion: 'v0.167.0',
  summary: { received: 2, kept: 1, dropped: 1 },
  results: [
    {
      id: 'kept-1',
      status: 'kept',
      before: { id: 'kept-1', body: 'authentication accepted' },
      after: {
        id: 'kept-1',
        body: 'authentication accepted',
        attributes: { 'event.kind': 'event' },
      },
      diff: [{ op: 'add', path: '/attributes/event.kind', after: 'event' }],
      diagnostics: [],
    },
    {
      id: 'drop-1',
      status: 'dropped',
      before: { id: 'drop-1', body: 'health check' },
      diff: [],
      diagnostics: [
        {
          code: 'fixture_dropped',
          path: '/fixtures/1',
          message: 'Collector emitted no output for fixture',
        },
      ],
    },
  ],
  diagnostics: [],
};

const history = [
  {
    _id: '507f1f77bcf86cd799439021',
    version: 3,
    actor: {
      userId: '507f1f77bcf86cd799439031',
      email: 'operator@example.test',
    },
    at: '2026-08-30T11:00:00.000Z',
    before: { name: 'Security events v2', enabled: false },
    after: { name: 'Security events', enabled: false },
    reason: 'Prepared for staging',
  },
  {
    _id: '507f1f77bcf86cd799439022',
    version: 2,
    actor: {
      userId: '507f1f77bcf86cd799439031',
      email: 'operator@example.test',
    },
    at: '2026-08-30T10:30:00.000Z',
    before: { name: 'Security events v1', enabled: false },
    after: {
      name: 'Security events v2',
      enabled: false,
      bounded: 'x'.repeat(4_300),
    },
  },
];

const receipt = {
  id: '507f1f77bcf86cd799439041',
  bundleId: '00000000-0000-4000-8000-000000000001',
  bundleDigest: `sha256:${'d'.repeat(43)}`,
  sequence: 4,
  sourceDeploymentId: '00000000-0000-4000-8000-00000000000a',
  sourceTeamProvenance: `sha256:${'p'.repeat(43)}`,
  signerFingerprint: `sha256:${'s'.repeat(43)}`,
  targetDeploymentId: '00000000-0000-4000-8000-00000000000b',
  targetTeamId: '507f1f77bcf86cd799439099',
  pipelineId: PIPELINE_ID,
  pipelineVersion: 4,
  importedAt: '2026-08-30T12:00:00.000Z',
};

const importPreviewRequest = {
  schemaVersion: 1,
  fixtures: [
    {
      id: 'fixture-1',
      body: 'authentication accepted',
      attributes: { hostname: 'edge-1' },
    },
    { id: 'fixture-2', body: 'health check' },
  ],
};

type RouteOptions = {
  previewFailsOnce?: boolean;
  rollbackConflictsOnce?: boolean;
  saveConflictsOnce?: boolean;
};

type RouteState = {
  mutationBodies: Array<{ path: string; body: string }>;
  importBundles: Buffer[];
  importRequests: Array<{ path: string; body: unknown }>;
  saveBodies: unknown[];
  rollbackBodies: unknown[];
  getSaveAttempts: () => number;
  getRollbackAttempts: () => number;
};

const jsonBody = (route: Route) => route.request().postDataJSON();

async function installPipelineRoutes(
  page: Page,
  options: RouteOptions = {},
): Promise<RouteState> {
  let pipelines = [{ ...initialPipeline }];
  let secrets: unknown[] = [];
  let previewAttempts = 0;
  let saveAttempts = 0;
  let rollbackAttempts = 0;
  const mutationBodies: RouteState['mutationBodies'] = [];
  const importBundles: Buffer[] = [];
  const importRequests: RouteState['importRequests'] = [];
  const saveBodies: unknown[] = [];
  const rollbackBodies: unknown[] = [];

  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() !== 'GET' && url.pathname.startsWith('/api/')) {
      mutationBodies.push({
        path: url.pathname,
        body: request.postData() ?? '',
      });
    }
  });

  await page.route(/\/api\/pipelines(?:\/.*)?$/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const pathname = url.pathname;

    if (pathname === '/api/pipelines/secrets') {
      if (method === 'POST') {
        const body = jsonBody(route);
        const secret = {
          id: '507f1f77bcf86cd799439051',
          name: body.name,
          keyFingerprint: `sha256:${'k'.repeat(43)}`,
          version: 1,
          createdAt: '2026-08-30T12:00:00.000Z',
          updatedAt: '2026-08-30T12:00:00.000Z',
        };
        secrets = [secret];
        return route.fulfill({ status: 201, json: secret });
      }
      return route.fulfill({ json: secrets });
    }

    if (pathname === '/api/pipelines/bundles/trust') {
      return route.fulfill({ status: 201, json: { state: 'active' } });
    }

    if (pathname === '/api/pipelines/bundles/imports/preview') {
      const body = jsonBody(route);
      // Decoding occurs only in the Node/Playwright interception boundary to
      // prove the browser transferred exactly the uploaded opaque bytes.
      const bundle = Buffer.from(body.bundle, 'base64url');
      importBundles.push(bundle);
      importRequests.push({ path: pathname, body });
      if (bundle.equals(WRONG_RECIPIENT_BUNDLE)) {
        return route.fulfill({
          status: 403,
          json: {
            code: 'wrong_recipient',
            message: 'Bundle is not admitted for this deployment',
          },
        });
      }
      return route.fulfill({
        json: {
          status: 'ready',
          bundleDigest: `sha256:${'b'.repeat(43)}`,
          pipelineHash: `sha256:${'h'.repeat(43)}`,
          preview,
        },
      });
    }

    if (pathname === '/api/pipelines/bundles/imports') {
      const body = jsonBody(route);
      importBundles.push(Buffer.from(body.bundle, 'base64url'));
      importRequests.push({ path: pathname, body });
      return route.fulfill({ status: 201, json: receipt });
    }

    if (/\/api\/pipelines\/[^/]+\/versions\/\d+\/bundle$/u.test(pathname)) {
      expect(jsonBody(route)).toEqual({
        version: 1,
        targetDeploymentId: '00000000-0000-4000-8000-00000000000b',
        targetRecipient: 'age1opaquePublicRecipient',
        targetRecipientFingerprint: `sha256:${'r'.repeat(43)}`,
        managedSecretBindings: [],
      });
      return route.fulfill({
        status: 200,
        headers: {
          'Content-Disposition':
            'attachment; filename="pipeline-to-deployment-b.clicksec-bundle.json"',
          'Content-Type':
            'application/vnd.clicksec.pipeline-bundle+json; version=1',
        },
        body: OPAQUE_BUNDLE,
      });
    }

    if (/\/api\/pipelines\/[^/]+\/preview$/u.test(pathname)) {
      previewAttempts += 1;
      if (options.previewFailsOnce && previewAttempts === 1) {
        return route.fulfill({
          status: 503,
          json: { code: 'timeout', message: 'Pipeline preview failed' },
        });
      }
      return route.fulfill({ json: preview });
    }

    if (/\/api\/pipelines\/[^/]+\/versions$/u.test(pathname)) {
      return route.fulfill({ json: history });
    }

    if (/\/api\/pipelines\/[^/]+\/rollbacks$/u.test(pathname)) {
      rollbackAttempts += 1;
      const body = jsonBody(route);
      rollbackBodies.push(body);
      if (options.rollbackConflictsOnce && rollbackAttempts === 1) {
        pipelines = [{ ...pipelines[0], version: 4 }];
        return route.fulfill({
          status: 409,
          json: { message: 'VersionConflictError' },
        });
      }
      pipelines = [{ ...pipelines[0], version: pipelines[0].version + 1 }];
      return route.fulfill({ json: pipelines[0] });
    }

    if (pathname === '/api/pipelines') {
      if (method === 'POST') {
        const body = jsonBody(route);
        const created = {
          ...body,
          id: CREATED_PIPELINE_ID,
          version: 1,
          createdAt: '2026-08-30T12:10:00.000Z',
          updatedAt: '2026-08-30T12:10:00.000Z',
        };
        pipelines = [created];
        return route.fulfill({ status: 201, json: created });
      }
      return route.fulfill({ json: pipelines });
    }

    if (/\/api\/pipelines\/[^/]+$/u.test(pathname) && method === 'PUT') {
      const body = jsonBody(route);
      saveAttempts += 1;
      saveBodies.push(body);
      if (options.saveConflictsOnce && saveAttempts === 1) {
        pipelines = [
          {
            ...pipelines[0],
            name: 'Server latest draft',
            version: body.version + 1,
          },
        ];
        return route.fulfill({
          status: 409,
          json: {
            code: 'version_conflict',
            message: 'Pipeline changed on the server',
          },
        });
      }
      const saved = {
        ...body,
        id: pathname.split('/').at(-1),
        version: body.version + 1,
        createdAt: pipelines[0].createdAt,
        updatedAt: '2026-08-30T12:15:00.000Z',
      };
      pipelines = [saved];
      return route.fulfill({ json: saved });
    }

    return route.fulfill({ status: 404, json: { message: 'Not found' } });
  });

  return {
    mutationBodies,
    importBundles,
    importRequests,
    saveBodies,
    rollbackBodies,
    getSaveAttempts: () => saveAttempts,
    getRollbackAttempts: () => rollbackAttempts,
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

async function capture(page: Page, fileName: string, fullPage = false) {
  await expect(page.getByText(SECRET_CANARY)).toHaveCount(0);
  expect(await page.content()).not.toContain(SECRET_CANARY);
  await expectNoPageOverflow(page);
  const screenshotPath = path.join(EVIDENCE_DIR, fileName);
  await page.screenshot({
    path: screenshotPath,
    fullPage,
    animations: 'disabled',
  });
  expect(
    fs.readFileSync(screenshotPath).includes(Buffer.from(SECRET_CANARY)),
  ).toBe(false);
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
  'ClickSec pipeline direct product route',
  { tag: ['@full-stack', '@pipelines'] },
  () => {
    test.beforeAll(() => fs.mkdirSync(EVIDENCE_DIR, { recursive: true }));

    test.beforeEach(async ({ page }) => {
      await applyLightMode(page);
      await page.setViewportSize({ width: 1440, height: 1000 });
    });

    test('uses the real session, creates a draft, and previews mixed outcomes in responsive keyboard drawers', async ({
      page,
    }) => {
      const state = await installPipelineRoutes(page, {
        saveConflictsOnce: true,
      });
      await page.goto('/pipelines?evidence=workspace-wide');
      await verifyRealSession(page);
      await expect(page).toHaveURL(/\/pipelines\?evidence=workspace-wide$/);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Pipelines' }),
      ).toBeVisible();

      await page
        .getByRole('button', { name: 'Create pipeline' })
        .first()
        .click();
      await expect(page.getByLabel('Pipeline name')).toHaveValue(
        'Untitled pipeline',
      );
      await page
        .getByLabel('Pipeline name')
        .fill('Security pipeline candidate');
      const saveDraft = page.getByRole('button', { name: 'Save draft' });
      await saveDraft.focus();
      await page.keyboard.press('Enter');
      const saveConflict = page.getByRole('alert', {
        name: 'Draft version conflict',
      });
      await expect(saveConflict).toBeVisible();
      await expect(saveConflict).toBeFocused();
      await expect(saveConflict).toContainText(
        'Pipeline changed on the server',
      );
      await expect(page.getByLabel('Pipeline name')).toHaveValue(
        'Security pipeline candidate',
      );
      expect(state.getSaveAttempts()).toBe(1);
      expect(state.saveBodies[0]).toMatchObject({
        name: 'Security pipeline candidate',
        version: 1,
      });

      const reviewLatest = page.getByRole('button', {
        name: 'Review latest version',
      });
      await reviewLatest.focus();
      await page.keyboard.press('Enter');
      const reconfirmSave = page.getByRole('button', {
        name: 'Reconfirm save against version 2',
      });
      await reconfirmSave.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.getByText('Security pipeline candidate').first(),
      ).toBeVisible();
      expect(state.getSaveAttempts()).toBe(2);
      expect(state.saveBodies[1]).toMatchObject({
        name: 'Security pipeline candidate',
        version: 2,
      });
      const saveRequest = state.mutationBodies.find(
        request => request.path === `/api/pipelines/${CREATED_PIPELINE_ID}`,
      );
      expect(saveRequest?.body).toContain('"version":1');
      await runAccessibilityAudit(page, '[data-testid="pipelines-page"]');
      await capture(page, SCREENSHOTS.workspace, true);

      const previewButton = page.getByRole('button', { name: 'Preview' });
      await previewButton.focus();
      await page.keyboard.press('Enter');
      await expect(
        page.getByRole('dialog', { name: 'Pipeline preview' }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Run preview' }).click();
      await expect(page.getByText('Kept: 1')).toBeVisible();
      await expect(page.getByText('Dropped: 1')).toBeVisible();
      await expect(page.getByText(/\/attributes\/event\.kind/u)).toBeVisible();
      await expect(
        page.getByText('Collector emitted no output for fixture'),
      ).toBeVisible();

      await page.setViewportSize({ width: 390, height: 844 });
      await expectNoPageOverflow(page);
      await runAccessibilityAudit(page, '[role="dialog"]');
      await capture(page, SCREENSHOTS.previewMixed);
      await page.keyboard.press('Escape');
      await expect(
        page.getByRole('dialog', { name: 'Pipeline preview' }),
      ).toBeHidden();
      await expect(previewButton).toBeFocused();

      await page.setViewportSize({ width: 320, height: 900 });
      await expectNoPageOverflow(page);
      await expect(page.getByRole('button', { name: 'Promote' })).toBeVisible();
      await page.setViewportSize({ width: 640, height: 900 });
      await expectNoPageOverflow(page);
    });

    test('keeps a failed preview failed and recovers only after an explicit rerun', async ({
      page,
    }) => {
      await installPipelineRoutes(page, { previewFailsOnce: true });
      await page.goto('/pipelines?evidence=preview-failure');
      await page.getByRole('button', { name: 'Preview' }).click();
      await page.getByRole('button', { name: 'Run preview' }).click();
      const failure = page.getByRole('alert', { name: 'Preview failed' });
      await expect(failure).toContainText('timeout');
      await expect(page.getByText('Kept: 1')).toHaveCount(0);
      await capture(page, SCREENSHOTS.previewFailure);
      await page.getByRole('button', { name: 'Run preview again' }).click();
      await expect(page.getByText('Kept: 1')).toBeVisible();
      await expect(failure).toHaveCount(0);
    });

    test('keeps secrets write-only and bundle bytes opaque through export, dry-run, apply, repeat, and rejection', async ({
      page,
    }) => {
      const state = await installPipelineRoutes(page);
      await page.goto('/pipelines?evidence=promotion');
      await verifyRealSession(page);
      await page.getByRole('button', { name: 'Promote' }).click();
      await expect(
        page.getByRole('dialog', { name: 'Pipeline promotion' }),
      ).toBeVisible();

      await page.getByLabel('Secret name').fill('HEC token');
      const secretInput = page.getByLabel('Secret value');
      await expect(secretInput).toHaveAttribute('type', 'password');
      await secretInput.fill(SECRET_CANARY);
      await page.getByRole('button', { name: 'Store managed secret' }).click();
      await expect(secretInput).toHaveValue('');
      await expect(page.getByText('Secret stored')).toBeVisible();

      await expect(
        page.getByRole('heading', { name: 'Source signer trust' }),
      ).toBeVisible();
      await page
        .getByLabel('Source deployment ID')
        .fill('00000000-0000-4000-8000-00000000000a');
      await page
        .getByLabel('Source signer key ID')
        .fill('00000000-0000-4000-8000-00000000000c');
      await page
        .getByRole('textbox', {
          name: 'Source signer fingerprint',
          exact: true,
        })
        .fill(`sha256:${'s'.repeat(43)}`);
      await page.getByLabel('Source signer public key').fill('opaquePublicKey');
      await page.getByRole('button', { name: 'Register signer trust' }).click();
      await expect(page.getByText('Signer trust registered')).toBeVisible();

      await expect(
        page.getByRole('heading', { name: 'Target recipient' }),
      ).toBeVisible();
      await page
        .getByLabel('Target deployment ID')
        .fill('00000000-0000-4000-8000-00000000000b');
      await page
        .getByLabel('Target age recipient')
        .fill('age1opaquePublicRecipient');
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
      const downloaded = Buffer.concat(chunks);
      expect(downloaded).toEqual(OPAQUE_BUNDLE);
      expect(createHash('sha256').update(downloaded).digest('hex')).toBe(
        createHash('sha256').update(OPAQUE_BUNDLE).digest('hex'),
      );
      await expect(page.getByText('Opaque bundle downloaded')).toBeVisible();

      const upload = page.getByLabel('Opaque promotion bundle');
      await upload.setInputFiles({
        name: 'opaque-bundle.bin',
        mimeType: 'application/octet-stream',
        buffer: OPAQUE_BUNDLE,
      });
      await page.getByRole('button', { name: 'Dry run import' }).click();
      await expect(page.getByText('Admission ready')).toBeVisible();
      await expect(
        page.getByLabel('Expected target pipeline version'),
      ).toHaveValue('3');

      await upload.setInputFiles({
        name: 'opaque-bundle.bin',
        mimeType: 'application/octet-stream',
        buffer: REPLACEMENT_BUNDLE,
      });
      await expect(page.getByText('Admission ready')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Apply import' }),
      ).toBeDisabled();
      await page.getByRole('button', { name: 'Dry run import' }).click();
      await expect(page.getByText('Admission ready')).toBeVisible();

      const expectedVersion = page.getByLabel(
        'Expected target pipeline version',
      );
      await expectedVersion.focus();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.type('4');
      await expect(page.getByText('Admission ready')).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Apply import' }),
      ).toBeDisabled();
      await page.getByRole('button', { name: 'Dry run import' }).click();
      await expect(page.getByText('Admission ready')).toBeVisible();
      await page.getByRole('button', { name: 'Apply import' }).click();
      await expect(
        page.getByText('Imported as pipeline version 4'),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Apply import again' }).click();
      await expect(page.getByText('Exact repeat is idempotent')).toBeVisible();
      expect(state.importBundles.slice(0, 5)).toEqual([
        OPAQUE_BUNDLE,
        REPLACEMENT_BUNDLE,
        REPLACEMENT_BUNDLE,
        REPLACEMENT_BUNDLE,
        REPLACEMENT_BUNDLE,
      ]);
      expect(state.importRequests.slice(0, 5)).toEqual([
        {
          path: '/api/pipelines/bundles/imports/preview',
          body: {
            bundle: OPAQUE_BUNDLE.toString('base64url'),
            expectedVersion: 3,
            preview: importPreviewRequest,
          },
        },
        {
          path: '/api/pipelines/bundles/imports/preview',
          body: {
            bundle: REPLACEMENT_BUNDLE.toString('base64url'),
            expectedVersion: 3,
            preview: importPreviewRequest,
          },
        },
        {
          path: '/api/pipelines/bundles/imports/preview',
          body: {
            bundle: REPLACEMENT_BUNDLE.toString('base64url'),
            expectedVersion: 4,
            preview: importPreviewRequest,
          },
        },
        {
          path: '/api/pipelines/bundles/imports',
          body: {
            bundle: REPLACEMENT_BUNDLE.toString('base64url'),
            expectedVersion: 4,
            preview: importPreviewRequest,
          },
        },
        {
          path: '/api/pipelines/bundles/imports',
          body: {
            bundle: REPLACEMENT_BUNDLE.toString('base64url'),
            expectedVersion: 4,
            preview: importPreviewRequest,
          },
        },
      ]);
      await page
        .getByText('Exact repeat is idempotent')
        .scrollIntoViewIfNeeded();
      await capture(page, SCREENSHOTS.promotion);

      await page
        .getByRole('button', { name: 'Dry run another bundle' })
        .click();
      await upload.setInputFiles({
        name: 'wrong-recipient.bin',
        mimeType: 'application/octet-stream',
        buffer: WRONG_RECIPIENT_BUNDLE,
      });
      await page.getByRole('button', { name: 'Dry run import' }).click();
      const rejection = page.getByRole('alert', { name: 'Import rejected' });
      await expect(rejection).toContainText('wrong_recipient');
      await expect(rejection).toContainText(
        'No pipeline, history, secret, or receipt mutation',
      );
      await rejection.scrollIntoViewIfNeeded();
      await capture(page, SCREENSHOTS.rejection);

      const browserStorage = await page.evaluate(() => ({
        local: JSON.stringify(localStorage),
        session: JSON.stringify(sessionStorage),
      }));
      expect(browserStorage.local).not.toContain(SECRET_CANARY);
      expect(browserStorage.session).not.toContain(SECRET_CANARY);
      const canaryRequests = state.mutationBodies.filter(request =>
        request.body.includes(SECRET_CANARY),
      );
      expect(canaryRequests).toHaveLength(1);
      expect(canaryRequests[0].path).toBe('/api/pipelines/secrets');
      expect(
        state.mutationBodies
          .filter(request => request.path !== '/api/pipelines/secrets')
          .map(request => request.body)
          .join('\n'),
      ).not.toContain(SECRET_CANARY);
    });

    test('guards rollback with expected version and requires refetch, review, and reconfirm after 409', async ({
      page,
    }) => {
      const state = await installPipelineRoutes(page, {
        rollbackConflictsOnce: true,
      });
      await page.goto('/pipelines?evidence=history-conflict');
      const historyButton = page.getByRole('button', { name: 'History' });
      await historyButton.focus();
      await page.keyboard.press('Enter');
      const drawer = page.getByRole('dialog', { name: 'Pipeline history' });
      await expect(drawer).toBeVisible();
      await expect(drawer.getByText('… bounded')).toBeVisible();
      await expect(
        drawer.getByRole('button', {
          name: 'Copy HEC token key fingerprint',
        }),
      ).toHaveCount(0);
      await drawer
        .getByRole('button', { name: 'Roll back to version 2' })
        .click();
      await page
        .getByLabel('Rollback reason')
        .fill('Restore reviewed snapshot');
      await page
        .getByRole('button', { name: 'Confirm rollback from version 3' })
        .click();
      const conflict = page.getByRole('alert', { name: 'Version conflict' });
      await expect(conflict).toContainText('refetch, review, and reconfirm');
      expect(state.getRollbackAttempts()).toBe(1);
      expect(state.rollbackBodies[0]).toEqual({
        expectedVersion: 3,
        targetVersion: 2,
        reason: 'Restore reviewed snapshot',
      });
      await capture(page, SCREENSHOTS.historyConflict);

      await page.getByRole('button', { name: 'Review latest version' }).click();
      await expect(page.getByText('Reconfirmation required')).toBeVisible();
      await drawer
        .getByRole('button', { name: 'Roll back to version 2' })
        .click();
      await page
        .getByRole('button', { name: 'Confirm rollback from version 4' })
        .click();
      await expect(page.getByLabel('Rollback reason')).toHaveCount(0);
      expect(state.getRollbackAttempts()).toBe(2);
      expect(state.rollbackBodies[1]).toEqual({
        expectedVersion: 4,
        targetVersion: 2,
        reason: 'Restore reviewed snapshot',
      });

      await runAccessibilityAudit(page, '[role="dialog"]');
      await page.keyboard.press('Escape');
      await expect(drawer).toBeHidden();
      await expect(historyButton).toBeFocused();
    });
  },
);
