import { expect, test } from './utils/base-test';

test('viewer reads investigations while mutation and export controls stay hidden', async ({
  page,
}) => {
  const id = '507f1f77bcf86cd799439041';
  const doc = {
    _id: id,
    name: 'Read-only investigation',
    summary: 'Observed activity',
    status: 'open',
    evidence: [],
    findings: [],
  };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/me')
      return route.fulfill({
        json: {
          id: '507f1f77bcf86cd799439011',
          name: 'Viewer',
          email: 'viewer@example.test',
          accessKey: '',
          role: 'viewer',
          permissions: ['telemetry:read'],
          createdAt: '2026-10-06T00:00:00Z',
          team: {
            id: '507f1f77bcf86cd799439012',
            name: 'Team',
            allowedAuthMethods: ['password'],
          },
          aiAssistantEnabled: false,
        },
      });
    if (path === '/api/installation')
      return route.fulfill({ json: { cases: 'full' } });
    if (path === '/api/cases') return route.fulfill({ json: { data: [doc] } });
    if (path === `/api/cases/${id}`)
      return route.fulfill({ json: { data: doc } });
    if (path === `/api/cases/${id}/timeline`)
      return route.fulfill({
        json: {
          data: {
            caseId: id,
            total: 0,
            resolved: 0,
            unavailable: 0,
            partial: false,
            entries: [],
            entities: {},
          },
        },
      });
    return route.fulfill({ json: [] });
  });
  await page.goto('/cases');
  await expect(
    page.getByRole('link', { name: 'Read-only investigation' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Create investigation' }),
  ).toHaveCount(0);
  await page.getByRole('link', { name: 'Read-only investigation' }).click();
  await expect(page.getByText('Observed activity')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Edit', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Add archive evidence' }),
  ).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Export evidence' })).toHaveCount(
    0,
  );
});
