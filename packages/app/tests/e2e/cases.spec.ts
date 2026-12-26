import { expect, test } from './utils/base-test';

const CASE_ID = '507f1f77bcf86cd799439041';
const SOURCE_ID = '507f1f77bcf86cd799439042';
const entry = {
  available: true,
  sourceId: SOURCE_ID,
  eventId: 'event-a',
  observedAt: '2026-10-06T10:00:00.000Z',
  addedAt: '2026-10-06T10:01:00.000Z',
  note: null as string | null,
  event: {
    ServiceName: 'api',
    Body: 'Failed login',
    LogAttributes: { 'user.name': "o'reilly" },
  },
  provenance: {
    sourceSnapshot: {
      connectionId: '507f1f77bcf86cd799439043',
      databaseName: 'default',
      tableName: 'otel_logs',
      kind: 'log',
    },
    contentHash: 'a'.repeat(64),
    searchContext: {
      from: 1791280800000,
      to: 1791281400000,
      where: "SeverityText = 'error'",
      whereLanguage: 'sql',
      filters: '[]',
    },
  },
};

test('investigation edits, evidence notes, source-scoped pivots and failure states', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let caseDoc = {
    _id: CASE_ID,
    name: 'Login investigation',
    summary: '',
    status: 'open',
    evidence: [{ sourceId: SOURCE_ID, eventId: 'event-a' }],
    updatedAt: '2026-10-06T10:01:00.000Z',
    findings: [
      {
        alertId: '507f1f77bcf86cd799439044',
        sourceId: SOURCE_ID,
        name: 'Admin failures',
        version: 1,
        addedAt: '2026-10-06T10:01:00.000Z',
        sourceSnapshot: entry.provenance.sourceSnapshot,
        searchContext: entry.provenance.searchContext,
      },
    ],
  };
  let created = false;
  let note: string | null = null;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/installation')
      return route.fulfill({
        json: {
          isTeamExisting: true,
          cases: 'full',
          oidc: { enabled: false, providerName: '' },
        },
      });
    if (path === '/api/me')
      return route.fulfill({
        json: {
          id: '507f1f77bcf86cd799439011',
          name: 'Analyst',
          email: 'analyst@example.invalid',
          accessKey: '',
          createdAt: '2026-10-06T00:00:00Z',
          team: {
            id: '507f1f77bcf86cd799439012',
            name: 'Test team',
            allowedAuthMethods: ['password'],
          },
          aiAssistantEnabled: false,
          role: 'analyst',
          permissions: [
            'telemetry:read',
            'investigation:write',
            'evidence:export',
          ],
        },
      });
    if (path === '/api/sources')
      return route.fulfill({
        json: [
          {
            id: SOURCE_ID,
            kind: 'log',
            name: 'Investigation logs',
            connection: '507f1f77bcf86cd799439043',
            from: {
              databaseName: 'default',
              tableName: 'otel_logs',
              clicksecExactRead: 'event-id-v1',
            },
            timestampValueExpression: 'Timestamp',
          },
        ],
      });
    if (path === '/api/cases') {
      if (route.request().method() === 'POST') {
        created = true;
        caseDoc = { ...caseDoc, ...route.request().postDataJSON() };
        return route.fulfill({ json: { data: caseDoc } });
      }
      return route.fulfill({ json: { data: created ? [caseDoc] : [] } });
    }
    if (path === `/api/cases/${CASE_ID}`) {
      if (route.request().method() === 'PATCH')
        caseDoc = { ...caseDoc, ...route.request().postDataJSON() };
      return route.fulfill({ json: { data: caseDoc } });
    }
    if (path === `/api/cases/${CASE_ID}/evidence`) {
      note = route.request().postDataJSON().note;
      return route.fulfill({ json: { data: caseDoc } });
    }
    if (path === `/api/cases/${CASE_ID}/timeline`)
      return route.fulfill({
        json: {
          data: {
            caseId: CASE_ID,
            total: 2,
            resolved: 1,
            unavailable: 1,
            partial: true,
            entities: {},
            entries: [
              { ...entry, note },
              {
                ...entry,
                eventId: 'unreachable',
                available: false,
                event: undefined,
                unavailableReason: 'unavailable',
                provenance: undefined,
              },
            ],
          },
        },
      });
    if (path === '/api/team')
      return route.fulfill({
        json: {
          id: '507f1f77bcf86cd799439012',
          name: 'Test team',
          allowedAuthMethods: ['password'],
        },
      });
    if (
      path === '/api/favorites' ||
      path === '/api/saved-search' ||
      path === '/api/dashboards' ||
      path === '/api/connections'
    )
      return route.fulfill({ json: [] });
    return route.fulfill({ json: {} });
  });
  await page.goto('/cases');
  await expect(page.getByTestId('nav-link-cases')).toBeVisible();
  await expect(page.getByText('No investigations yet')).toBeVisible();
  await page
    .getByRole('button', { name: 'Create investigation', exact: true })
    .click();
  await page.getByLabel('Name', { exact: true }).fill('Login investigation');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page
    .getByRole('link', { name: 'Login investigation', exact: true })
    .click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page
    .getByRole('textbox', { name: 'Summary' })
    .fill('Confirmed suspicious login');
  await page.getByRole('button', { name: 'Save investigation' }).click();
  await expect(page.getByText('Investigation saved')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(caseDoc.summary).toBe('Confirmed suspicious login');
  const findingLink = await page
    .getByRole('link', { name: 'Search these events' })
    .getAttribute('href');
  expect(new URL(findingLink!, 'http://test').searchParams.get('where')).toBe(
    "SeverityText = 'error'",
  );
  await page.getByRole('button', { name: 'Add note: Failed login' }).click();
  await page
    .getByLabel('Evidence note', { exact: true })
    .fill('Correlated with host evidence');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect.poll(() => note).toBe('Correlated with host evidence');
  await expect(
    page.getByRole('cell').getByText('Correlated with host evidence'),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Find related: Failed login' })
    .click();
  const pivot = await page
    .getByRole('link', { name: "Find user.name: o'reilly" })
    .getAttribute('href');
  const parsed = new URL(pivot!, 'http://test');
  expect(parsed.searchParams.get('source')).toBe(SOURCE_ID);
  expect(parsed.searchParams.get('from')).toBe('1791280800000');
  expect(parsed.searchParams.get('where')).toContain(
    "LogAttributes`['user.name'] = 'o\\'reilly'",
  );
  await expect(
    page.getByText('Storage could not be queried. Retry when it is available.'),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Export evidence' }),
  ).toHaveAttribute('href', `/api/cases/${CASE_ID}/export`);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText('Confirmed suspicious login')).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true);
  await testInfo.attach('investigation-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
  expect(errors).toEqual([]);
});

test('failed case listing remains an error instead of an empty investigation list', async ({
  page,
}) => {
  await page.route('**/api/cases', route =>
    route.fulfill({ status: 503, json: { error: 'Unavailable' } }),
  );
  await page.route('**/api/me', route =>
    route.fulfill({
      json: {
        id: '507f1f77bcf86cd799439011',
        name: 'Analyst',
        email: 'analyst@example.invalid',
        team: { name: 'Test team' },
        role: 'analyst',
        permissions: ['telemetry:read', 'investigation:write'],
      },
    }),
  );
  await page.route('**/api/favorites', route => route.fulfill({ json: [] }));
  await page.route('**/api/dashboards', route => route.fulfill({ json: [] }));
  await page.route('**/api/saved-search', route => route.fulfill({ json: [] }));
  await page.goto('/cases');
  await expect(page.getByText('Could not load investigations')).toBeVisible({
    timeout: 20000,
  });
  await expect(page.getByText('No investigations yet')).toBeHidden();
});
