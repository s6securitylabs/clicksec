import { expect, test } from './utils/base-test';

test('attaches a checked owned archive reference and retains its event in the timeline', async ({
  page,
}) => {
  const id = '507f1f77bcf86cd799439041';
  const sourceId = '507f1f77bcf86cd799439042';
  const pipelineId = '507f1f77bcf86cd799439043';
  const eventId = 'a'.repeat(64);
  let attached = false;
  let sent: unknown;
  const caseDoc = {
    _id: id,
    name: 'Archived activity',
    summary: '',
    status: 'open',
    evidence: [],
    findings: [],
  };
  await page.route('**/api/**', async route => {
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
          email: 'archive@example.test',
          accessKey: '',
          createdAt: '2026-10-06T00:00:00Z',
          team: {
            id: '507f1f77bcf86cd799439012',
            name: 'Team',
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
            id: sourceId,
            name: 'Archive logs',
            kind: 'log',
            connection: '507f1f77bcf86cd799439044',
            from: { databaseName: 'default', tableName: 'otel_logs' },
            timestampValueExpression: 'Timestamp',
          },
        ],
      });
    if (path === '/api/pipelines')
      return route.fulfill({
        json: [{ id: pipelineId, name: 'Security pipeline' }],
      });
    if (path === `/api/pipelines/${pipelineId}/lake/exports`)
      return route.fulfill({
        json: {
          manifests: [
            {
              manifestId: 'checked-native',
              signal: 'logs',
              table: 'otel_logs',
              rowCount: 1,
              manifestHash: 'b'.repeat(64),
              schemaHash: 'c'.repeat(64),
            },
          ],
        },
      });
    if (path === `/api/cases/${id}/evidence`) {
      sent = route.request().postDataJSON();
      attached = true;
      return route.fulfill({ json: { data: caseDoc } });
    }
    if (path === `/api/cases/${id}`)
      return route.fulfill({ json: { data: caseDoc } });
    if (path === `/api/cases/${id}/timeline`)
      return route.fulfill({
        json: {
          data: {
            caseId: id,
            total: attached ? 1 : 0,
            resolved: attached ? 1 : 0,
            unavailable: 0,
            partial: false,
            entities: {},
            entries: attached
              ? [
                  {
                    available: true,
                    sourceId,
                    eventId,
                    observedAt: null,
                    addedAt: '2026-10-06T10:00:00Z',
                    note: 'Archived evidence',
                    event: { Body: 'Preserved archive row' },
                    provenance: {
                      archive: {
                        pipelineId,
                        manifestId: 'checked-native',
                        signal: 'logs',
                        manifestHash: 'b'.repeat(64),
                        schemaHash: 'c'.repeat(64),
                      },
                    },
                  },
                ]
              : [],
          },
        },
      });
    if (path === '/api/saved-search') return route.fulfill({ json: [] });
    return route.fulfill({ json: [] });
  });
  await page.goto(`/cases/${id}`);
  await page.getByRole('button', { name: 'Add archive evidence' }).click();
  await page
    .getByRole('combobox', { name: 'Evidence source', exact: true })
    .click();
  await page.getByRole('option', { name: 'Archive logs' }).click();
  await page
    .getByRole('combobox', { name: 'Archive pipeline', exact: true })
    .click();
  await page.getByRole('option', { name: 'Security pipeline' }).click();
  await page
    .getByRole('combobox', { name: 'Pinned archive', exact: true })
    .click();
  await page.getByRole('option', { name: /checked-native/ }).click();
  await page.getByLabel('Event ID', { exact: true }).fill(eventId);
  await page.getByLabel('Evidence note').fill('Archived evidence');
  await page.getByRole('button', { name: 'Attach archive evidence' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByText('Preserved archive row', { exact: false }),
  ).toBeVisible();
  expect(sent).toEqual({
    sourceId,
    eventId,
    note: 'Archived evidence',
    archive: { pipelineId, manifestId: 'checked-native', signal: 'logs' },
  });
});
