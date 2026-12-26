import { z } from 'zod';
import { expect, test } from '@playwright/test';

import { SecurityDashboardPage } from './SecurityDashboardPage';
import {
  createSecurityInvestigation,
  type SecurityInvestigation,
} from './securityInvestigationFixture';

const tileSchema = z
  .object({
    id: z.string().min(1),
    config: z
      .object({
        name: z.string(),
        displayType: z.literal('search'),
        source: z.string(),
        select: z.string(),
        where: z.string(),
        whereLanguage: z.literal('sql'),
      })
      .passthrough(),
  })
  .passthrough();
const dashboardSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{24}$/),
  name: z.string(),
  tiles: z.array(tileSchema),
});

async function appendEvent(proof: SecurityInvestigation) {
  return z.object({ body: z.string().min(1) }).parse(
    await proof.fixture.command({
      action: 'security_append',
      teamId: proof.teamId,
    }),
  ).body;
}

/** Read-only API assertions supplement, never replace, authored UI actions. */
async function persistedDashboard(proof: SecurityInvestigation, id: string) {
  const response = await proof.page.request.get(
    `${proof.fixture.baseURL}/api/dashboards`,
  );
  expect(response.status()).toBe(200);
  // Other built-in dashboards can have non-search tiles.
  const dashboards = z
    .array(z.object({ id: z.string() }).passthrough())
    .parse(await response.json());
  return dashboardSchema.parse(
    dashboards.find(dashboard => dashboard.id === id),
  );
}

test(
  'saved security dashboard persists authored event tiles and refreshes a real evolving stream manually and Live',
  { tag: ['@full-stack', '@dashboard'] },
  async ({ browser }, testInfo) => {
    const proof = await createSecurityInvestigation(browser);
    const pageErrors: string[] = [];
    proof.page.on('pageerror', error => pageErrors.push(error.message));
    try {
      const { page, fixture, prepared } = proof;
      const dashboard = new SecurityDashboardPage(page, fixture.baseURL);
      const sourcesResponse = await page.request.get(
        `${fixture.baseURL}/api/sources`,
      );
      expect(sourcesResponse.status()).toBe(200);
      const source = z
        .object({ id: z.string(), name: z.string().min(1) })
        .parse(
          z
            .array(z.object({ id: z.string(), name: z.string() }))
            .parse(await sourcesResponse.json())
            .find(source => source.id === prepared.sourceId),
        );
      expect(source.id).toBe(prepared.sourceId);

      await dashboard.goto();
      const createdResponse = await dashboard.createSaved();
      expect(createdResponse.status()).toBe(200);
      const created = dashboardSchema.parse(await createdResponse.json());
      expect(created.tiles).toEqual([]);
      const id = dashboard.getCurrentDashboardId();
      expect(id).toBe(created.id);
      await expect(dashboard.temporaryDashboardBanner).toBeHidden();
      expect(
        (
          await dashboard.nameDashboard(
            created.name,
            'Owned security dashboard',
          )
        ).status(),
      ).toBe(200);
      const name = 'Owned security dashboard — edited';
      expect(
        (
          await dashboard.nameDashboard('Owned security dashboard', name)
        ).status(),
      ).toBe(200);
      expect((await persistedDashboard(proof, id)).name).toBe(name);

      // The fixture's prepared windows are closed in the past. A distinct
      // current write BEFORE applying the rolling window guarantees preview
      // data without clock shifting, request interception, sleeps or retries.
      const previewEvent = await appendEvent(proof);
      await dashboard.useRollingWindow();
      // INFO uses the same service as WARN. Preserve the explicit ServiceName
      // predicate AND the fixture's prepared filter, not a vacuous time exclusion.
      const where = [
        "ServiceName = 'security-investigation'",
        ...prepared.filters.map(filter => filter.condition),
      ].join(' AND ');
      const tileName = 'Owned security events';
      await dashboard.authorEventTile(
        tileName,
        source.name,
        prepared.select,
        where,
      );
      await dashboard.runPreview();
      await expect(dashboard.previewBody(previewEvent)).toBeVisible({
        timeout: 30000,
      });
      await expect(dashboard.previewBody(prepared.filteredBody)).toBeHidden();
      await dashboard.saveEventTile();
      await expect(dashboard.getTiles()).toHaveCount(1);
      await expect(dashboard.body(previewEvent)).toBeVisible({
        timeout: 30000,
      });
      // Seeing the prepared positive control makes the INFO absence meaningful.
      await expect(dashboard.body(prepared.hotBody).first()).toBeVisible();
      await expect(dashboard.body(prepared.filteredBody)).toBeHidden();
      const initial = await persistedDashboard(proof, id);
      expect(initial.tiles).toHaveLength(1);
      expect(initial.tiles[0].config).toMatchObject({
        name: tileName,
        displayType: 'search',
        source: prepared.sourceId,
        select: prepared.select,
        where,
        whereLanguage: 'sql',
      });

      const editedTileName = 'Owned security events — edited';
      const editedSelect = `${prepared.select}, SeverityText`;
      await dashboard.editEventTile(editedTileName, editedSelect);
      await expect(dashboard.chartEditor.source).toHaveValue(source.name);
      await dashboard.runPreview();
      await expect(dashboard.previewBody(previewEvent)).toBeVisible({
        timeout: 30000,
      });
      await dashboard.saveEventTile();
      const edited = await persistedDashboard(proof, id);
      expect(edited.name).toBe(name);
      expect(edited.tiles).toHaveLength(1);
      expect(edited.tiles[0].id).toBe(initial.tiles[0].id);
      expect(edited.tiles[0].config).toMatchObject({
        ...initial.tiles[0].config,
        name: editedTileName,
        select: editedSelect,
      });
      await dashboard.reload();
      await expect(dashboard.getDashboardHeading(name)).toBeVisible();
      await expect(dashboard.getTiles()).toHaveCount(1);
      await expect(
        dashboard.getTile(0).getByText(editedTileName, { exact: true }),
      ).toBeVisible();
      await expect(dashboard.body(previewEvent)).toBeVisible({
        timeout: 30000,
      });
      await expect(dashboard.body(prepared.filteredBody)).toBeHidden();
      expect(await persistedDashboard(proof, id)).toEqual(edited);

      const manualEvent = await appendEvent(proof);
      expect(manualEvent).not.toBe(previewEvent);
      await expect(dashboard.body(manualEvent)).toBeHidden();
      await dashboard.refreshManually();
      await expect(dashboard.body(manualEvent)).toBeVisible({ timeout: 30000 });
      await expect(dashboard.body(prepared.filteredBody)).toBeHidden();

      await dashboard.enableLive();
      // Arm before IPC ingestion; only real dashboard auto-refresh may reveal
      // this subsequent event (no Run, manual refresh, navigation or reload).
      const liveRows = dashboard.waitForLiveRows();
      const liveEvent = await appendEvent(proof);
      expect([previewEvent, manualEvent]).not.toContain(liveEvent);
      await liveRows;
      await expect(dashboard.body(liveEvent)).toBeVisible({ timeout: 30000 });
      await expect(dashboard.body(manualEvent)).toBeVisible();
      await expect(dashboard.body(prepared.filteredBody)).toBeHidden();
      await expect(dashboard.live).toHaveAttribute(
        'title',
        'Disable auto-refresh',
      );
      await expect(dashboard.editor).toBeHidden();
      await dashboard.attachScreenshot(testInfo);
      expect(pageErrors).toEqual([]);
    } finally {
      await proof.close();
    }
  },
);
