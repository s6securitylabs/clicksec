import { z } from 'zod';

import { expect, test } from '../utils/base-test';

import { verifySecurityNavigation } from './securityAccessibilityJourney';
import {
  createSecurityInvestigation,
  type SecurityInvestigation,
} from './securityInvestigationFixture';
import { SecuritySearchPage } from './securitySearchPage';

const recoveryTimeout = 30000;

async function appendEvent(proof: SecurityInvestigation, eventTime?: string) {
  return z.object({ body: z.string().min(1) }).parse(
    await proof.fixture.command({
      action: 'security_append',
      teamId: proof.teamId,
      ...(eventTime === undefined ? {} : { eventTime }),
    }),
  ).body;
}

test('saved search preserves authored context, tails a real evolving stream and pivots from log to the owned trace', async ({
  browser,
}) => {
  const proof = await createSecurityInvestigation(browser);
  try {
    const { page, fixture, prepared } = proof;
    const search = new SecuritySearchPage(
      page,
      fixture.baseURL,
      proof.savedSearchId,
    );
    await search.openFixedWindow({
      from: Date.parse(prepared.from),
      to: Date.parse(prepared.to),
    });
    await search.expectSecurityBrand();
    await verifySecurityNavigation(page);
    await expect(search.body(prepared.hotBody)).toBeVisible();
    await expect(search.body(prepared.filteredBody)).toBeHidden();
    const copyName = 'Saved security investigation copy';
    const savedResponse = await search.saveAsNewSearch(copyName);
    const savedSearchSchema = z.object({
      id: z.string().regex(/^[a-f0-9]{24}$/),
      name: z.string(),
      source: z.string(),
      select: z.string(),
      where: z.string(),
      whereLanguage: z.enum(['sql', 'lucene']),
      filters: z.array(z.unknown()),
    });
    expect(savedResponse.status()).toBe(200);
    const created = savedSearchSchema
      .extend({ _id: z.string().regex(/^[a-f0-9]{24}$/) })
      .parse(await savedResponse.json());
    const copyId = created._id;
    expect(created.id).toBe(copyId);
    expect(copyId).not.toBe(proof.savedSearchId);
    expect(savedSearchSchema.parse(created)).toEqual({
      id: copyId,
      name: copyName,
      source: prepared.sourceId,
      select: prepared.select,
      where: "ServiceName = 'security-investigation'",
      whereLanguage: 'sql',
      filters: prepared.filters,
    });
    await expect(page).toHaveURL(url => url.pathname === `/search/${copyId}`);
    await expect(search.savedSearchName).toHaveText(copyName);
    const retained = savedSearchSchema.parse(
      z
        .array(savedSearchSchema)
        .parse(
          await (
            await page.request.get(`${fixture.baseURL}/api/saved-search`)
          ).json(),
        )
        .find(search => search.id === copyId),
    );
    expect(retained).toEqual(savedSearchSchema.parse(created));
    await search.reload();
    await expect(search.savedSearchName).toHaveText(copyName);
    await expect(search.body(prepared.hotBody)).toBeVisible();
    await search.viewTraceFor(prepared.hotBody);
    await expect(
      search.traceSpan(`security-investigation ${prepared.spanName}`),
    ).toBeVisible();
    await expect(search.unrelatedSpan(prepared.unrelatedSpanName)).toBeHidden();
    const copy = new SecuritySearchPage(page, fixture.baseURL, copyId);
    await copy.openLiveTail();
    await expect(copy.savedSearchName).toHaveText(copyName);
    await expect(copy.body(prepared.hotBody).first()).toBeVisible();
    await copy.selectOneSecondCadence();
    await copy.expectLiveTail();
    const appended = await appendEvent(proof);
    await expect(copy.body(appended)).toBeVisible();
    await expect(copy.body(prepared.filteredBody)).toBeHidden();
    await copy.expectLiveTail();
  } finally {
    await proof.close();
  }
});

test(
  'fixed-window search recovers newly ingested late-arriving events across disconnect without reload or Run',
  { tag: ['@full-stack', '@search'] },
  async ({ browser }, testInfo) => {
    const proof = await createSecurityInvestigation(browser);
    try {
      const search = new SecuritySearchPage(
        proof.page,
        proof.fixture.baseURL,
        proof.savedSearchId,
      );
      // Author a genuinely past, second-granularity absolute window. Both new
      // ClickHouse writes arrive now, but carry event times inside that closed
      // window, just like delayed security logs. No browser Date shift is needed.
      const window = {
        from: Date.parse(proof.prepared.from),
        to: Date.parse(proof.prepared.to),
      };
      const beforeOffline = await appendEvent(
        proof,
        new Date(window.to - 2000).toISOString(),
      );
      await search.openFixedWindow(window);
      await expect(search.body(beforeOffline)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await search.expectFixedWindow(window);

      await search.setOffline(true);
      // Fixture IPC really ingests this late-arriving event during disconnect.
      const whileOffline = await appendEvent(
        proof,
        new Date(window.to - 1000).toISOString(),
      );
      expect(whileOffline).not.toBe(beforeOffline);
      await expect(search.body(whileOffline)).toBeHidden();
      await search.expectFixedWindow(window);

      await search.reconnectAndWaitForRows();
      // No navigation, Run, refresh or live-mode toggle after reconnect.
      await expect(search.body(whileOffline)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await expect(search.body(beforeOffline)).toBeVisible();
      await expect(search.body(proof.prepared.filteredBody)).toBeHidden();
      await search.expectFixedWindow(window);
      await search.attachScreenshot(testInfo, 'fixed-window-reconnected');
    } finally {
      await proof.close();
    }
  },
);

test(
  'live tail recovers offline and post-reconnect writes without reload or a live-mode toggle',
  { tag: ['@full-stack', '@search'] },
  async ({ browser }, testInfo) => {
    const proof = await createSecurityInvestigation(browser);
    try {
      const search = new SecuritySearchPage(
        proof.page,
        proof.fixture.baseURL,
        proof.savedSearchId,
      );
      await search.openLiveTail();
      await expect(search.body(proof.prepared.hotBody).first()).toBeVisible();
      await search.selectOneSecondCadence();
      const beforeOffline = await appendEvent(proof);
      await expect(search.body(beforeOffline)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await search.expectLiveTail();

      await search.setOffline(true);
      const whileOffline = await appendEvent(proof);
      expect(whileOffline).not.toBe(beforeOffline);
      await expect(search.body(whileOffline)).toBeHidden();
      await search.expectLiveTail();

      await search.setOffline(false);
      await expect(search.body(whileOffline)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await search.expectLiveTail();
      // A distinct later write proves that recovery restarts ongoing polling,
      // not merely a one-off reconnect fetch or a cached identical event body.
      const afterReconnect = await appendEvent(proof);
      expect([beforeOffline, whileOffline]).not.toContain(afterReconnect);
      await expect(search.body(afterReconnect)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await expect(search.body(proof.prepared.filteredBody)).toBeHidden();
      await search.expectLiveTail();
      await search.attachScreenshot(testInfo, 'live-tail-reconnected');
    } finally {
      await proof.close();
    }
  },
);

test(
  'user-paused live tail stays paused across reconnect until explicitly resumed',
  { tag: ['@full-stack', '@search'] },
  async ({ browser }, testInfo) => {
    const proof = await createSecurityInvestigation(browser);
    try {
      const search = new SecuritySearchPage(
        proof.page,
        proof.fixture.baseURL,
        proof.savedSearchId,
      );
      await search.openClockedLiveTail();
      // The installed clock still runs normally while real metadata,
      // optimization and row queries complete; do not use a 5s readiness bound.
      await expect(search.body(proof.prepared.hotBody).first()).toBeVisible({
        timeout: recoveryTimeout,
      });
      await search.selectOneSecondCadence();
      const beforePause = await appendEvent(proof);
      await expect(search.body(beforePause)).toBeVisible({
        timeout: recoveryTimeout,
      });
      const frozenWindow = await search.pauseByExpanding(beforePause);
      await search.setOffline(true);
      const whileOffline = await appendEvent(proof);
      expect(whileOffline).not.toBe(beforePause);
      await expect(search.body(whileOffline)).toBeHidden();

      await search.reconnectAndWaitForRows();
      await search.expectPaused(frozenWindow);
      await expect(search.body(beforePause)).toBeVisible();
      await expect(search.body(whileOffline)).toBeHidden();
      const afterReconnect = await appendEvent(proof);
      expect([beforePause, whileOffline]).not.toContain(afterReconnect);
      // A single immediate absence assertion can miss an accidentally restarted
      // timer. The real reconnect row response has completed above; now exercise
      // three 1s timer opportunities before proving the window stayed frozen.
      await search.advanceThreeLiveCadences();
      await search.expectPaused(frozenWindow);
      await expect(search.body(beforePause)).toBeVisible();
      await expect(search.body(whileOffline)).toBeHidden();
      await expect(search.body(afterReconnect)).toBeHidden();
      await search.attachScreenshot(testInfo, 'paused-live-tail-reconnected');

      // Only this intentional user action may resume live mode. Seeing both
      // unique rows also proves the paused assertions did not mask failed writes.
      await search.resume();
      await expect(search.body(whileOffline)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await expect(search.body(afterReconnect)).toBeVisible({
        timeout: recoveryTimeout,
      });
      await search.expectLiveTail();
    } finally {
      await proof.close();
    }
  },
);
