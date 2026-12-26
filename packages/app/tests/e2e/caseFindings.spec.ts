import { expect, test } from './utils/base-test';

test('a finding opens an existing case with its source-scoped query', async ({
  page,
}) => {
  const caseId = '507f1f77bcf86cd799439051';
  const alertId = '507f1f77bcf86cd799439052';
  const sourceId = '507f1f77bcf86cd799439053';
  const connection = '507f1f77bcf86cd799439054';
  const from = Date.parse('2026-10-06T10:00:00Z');
  const to = Date.parse('2026-10-06T10:05:00Z');
  let attached = false;
  let attachmentRequest: unknown;
  const caseDoc = {
    _id: caseId,
    name: 'Existing investigation',
    status: 'open',
    evidence: [],
    updatedAt: '2026-10-06T10:06:00Z',
  };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/installation')
      return route.fulfill({
        json: {
          isTeamExisting: true,
          oidc: { enabled: false, providerName: '' },
          cases: 'full',
        },
      });
    if (path === '/api/me')
      return route.fulfill({
        json: {
          id: '507f1f77bcf86cd799439011',
          name: 'Analyst',
          email: 'analyst@example.invalid',
          role: 'analyst',
          accessKey: '',
          team: {
            id: '507f1f77bcf86cd799439012',
            name: 'Test team',
            allowedAuthMethods: ['password'],
          },
          aiAssistantEnabled: false,
        },
      });
    if (path === '/api/alerts')
      return route.fulfill({
        json: {
          data: [
            {
              _id: alertId,
              name: 'Admin failures',
              interval: '5m',
              threshold: 1,
              thresholdType: 'above',
              channel: { type: null },
              state: 'ALERT',
              source: 'saved_search',
              savedSearchId: '507f1f77bcf86cd799439055',
              savedSearch: {
                _id: '507f1f77bcf86cd799439055',
                name: 'Denied logins',
                tags: [],
                createdAt: '2026-10-06T00:00:00Z',
                updatedAt: '2026-10-06T00:00:00Z',
              },
              createdAt: '2026-10-06T00:00:00Z',
              updatedAt: '2026-10-06T10:05:00Z',
              history: [
                {
                  state: 'ALERT',
                  counts: 2,
                  createdAt: '2026-10-06T10:05:00Z',
                  lastValues: [{ startTime: '2026-10-06T10:00:00Z', count: 2 }],
                },
              ],
            },
          ],
        },
      });
    if (path === '/api/cases')
      return route.fulfill({ json: { data: [caseDoc] } });
    if (path === `/api/cases/${caseId}/findings`) {
      attachmentRequest = route.request().postDataJSON();
      attached = true;
      return route.fulfill({ json: { data: caseDoc } });
    }
    if (path === `/api/cases/${caseId}`)
      return route.fulfill({
        json: {
          data: {
            ...caseDoc,
            findings: attached
              ? [
                  {
                    alertId,
                    sourceId,
                    name: 'Admin failures',
                    version: 1,
                    addedAt: '2026-10-06T10:06:00Z',
                    sourceSnapshot: {
                      connectionId: connection,
                      databaseName: 'default',
                      tableName: 'otel_logs',
                      kind: 'log',
                    },
                    searchContext: {
                      from,
                      to,
                      where: "SeverityText = 'error'",
                      whereLanguage: 'sql',
                      filters: '[]',
                    },
                  },
                ]
              : [],
          },
        },
      });
    if (path === `/api/cases/${caseId}/timeline`)
      return route.fulfill({
        json: {
          data: {
            caseId,
            total: 0,
            resolved: 0,
            unavailable: 0,
            partial: false,
            entities: {},
            entries: [],
          },
        },
      });
    if (path === '/api/sources')
      return route.fulfill({
        json: [
          {
            id: sourceId,
            name: 'Evidence logs',
            kind: 'log',
            connection,
            timestampValueExpression: 'Timestamp',
            from: { databaseName: 'default', tableName: 'otel_logs' },
          },
        ],
      });
    if (
      [
        '/api/favorites',
        '/api/saved-search',
        '/api/dashboards',
        '/api/connections',
      ].includes(path)
    )
      return route.fulfill({ json: [] });
    return route.fulfill({ json: {} });
  });
  await page.goto('/alerts');
  await page.getByRole('button', { name: 'Investigate finding' }).click();
  await page.getByRole('combobox', { name: 'Existing case' }).click();
  await page.getByRole('option', { name: 'Existing investigation' }).click();
  await page
    .getByRole('button', { name: 'Add finding to selected case' })
    .click();
  await expect.poll(() => attached).toBe(true);
  expect(attachmentRequest).toEqual({ alertId, from, to });
  await page.getByRole('link', { name: 'Open investigation' }).click();
  const href = await page
    .getByRole('link', { name: 'Search these events' })
    .getAttribute('href');
  const url = new URL(href!, 'http://test');
  expect(url.searchParams.get('source')).toBe(sourceId);
  expect(url.searchParams.get('from')).toBe(String(from));
  expect(url.searchParams.get('where')).toBe("SeverityText = 'error'");
  await expect(page.getByText('No evidence yet')).toBeVisible();
});
