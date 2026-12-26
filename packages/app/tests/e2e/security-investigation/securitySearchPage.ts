import type { Page, TestInfo } from '@playwright/test';

import { expect } from '../utils/base-test';

export type SecuritySearchWindow = { from: number; to: number };

/** Real saved-search UI; no request interception or replacement query data. */
export class SecuritySearchPage {
  constructor(
    readonly page: Page,
    private readonly baseURL: string,
    private readonly savedSearchId: string,
  ) {}

  get rows() {
    return this.page.getByTestId('search-results-table');
  }

  get savedSearchName() {
    return this.page.getByTestId('saved-search-name');
  }

  get resumeLiveTail() {
    return this.page.getByRole('button', {
      name: 'Resume Live Tail',
      exact: true,
    });
  }

  body(body: string) {
    return this.rows
      .getByRole('button', { name: 'View details for log entry', exact: true })
      .getByText(body, { exact: true });
  }

  async openFixedWindow(window: SecuritySearchWindow) {
    const range = new URLSearchParams({
      from: String(window.from),
      to: String(window.to),
      isLive: 'false',
    });
    await this.page.goto(
      `${this.baseURL}/search/${this.savedSearchId}?${range}`,
    );
  }

  async openClockedLiveTail() {
    // Install before navigation so every live-tail timer is tracked, but keep
    // normal advancement enabled while the real backend prepares the search.
    await this.page.clock.install();
    await this.page.clock.resume();
    const explained = this.page.waitForEvent('requestfinished', {
      predicate: request =>
        /^\/api\/clickhouse-proxy\/?$/.test(new URL(request.url()).pathname) &&
        /^EXPLAIN ESTIMATE\b/.test(request.postData() ?? '') &&
        /\bBody\b/.test(request.postData() ?? ''),
      timeout: 30000,
    });
    await this.openLiveTail();
    const request = await explained;
    const response = await request.response();
    expect(response?.ok()).toBe(true);
    // Flush deferred render/query scheduling only after a completed real
    // EXPLAIN (aborted requests cannot satisfy requestfinished). The caller
    // must still observe actual rendered rows before continuing.
    await this.page.clock.runFor(1000);
    // Keep browser wall time aligned with the real writer: advancing readiness
    // timers must not put later server-time events inside a future paused end.
    await this.page.clock.setSystemTime(Date.now());
  }

  async advanceThreeLiveCadences() {
    // Deterministically exercise three opportunities at the selected 1s cadence;
    // this advances browser timers rather than sleeping or mocking backend data.
    await this.page.clock.runFor(3000);
  }

  async openLiveTail() {
    await this.page.goto(
      `${this.baseURL}/search/${this.savedSearchId}?isLive=true`,
    );
  }

  async expectSecurityBrand() {
    await expect(
      this.page.getByTestId('app-nav').getByRole('img', {
        name: 'ClickSec',
        exact: true,
      }),
    ).toBeVisible();
    await expect(this.page.locator('html')).toHaveClass(
      /(^|\s)theme-clicksec(\s|$)/,
    );
  }

  async saveAsNewSearch(name: string) {
    await this.page.getByTestId('search-page-action-bar').click();
    await this.page
      .getByRole('menuitem', { name: 'Save as New Search', exact: true })
      .click();
    await this.page.getByTestId('save-search-name-input').fill(name);
    const saved = this.page.waitForResponse(
      response =>
        response.url().endsWith('/api/saved-search') &&
        response.request().method() === 'POST',
    );
    await this.page.getByTestId('save-search-submit-button').click();
    return saved;
  }

  async reload() {
    await this.page.reload();
  }

  async viewTraceFor(body: string) {
    await this.body(body).click();
    const viewTrace = this.page.getByRole('button', {
      name: 'View Trace',
      exact: true,
    });
    await expect(viewTrace).toBeEnabled();
    await viewTrace.click();
  }

  traceSpan(name: string) {
    return this.page.getByRole('button', { name, exact: true });
  }

  unrelatedSpan(name: string) {
    return this.page.getByText(name, { exact: true });
  }

  private cadence(value: string) {
    return this.page
      .getByRole('combobox')
      .and(this.page.locator(`input[value="${value}"]`));
  }

  async selectOneSecondCadence() {
    await expect(this.cadence('10s')).toBeVisible();
    await this.cadence('10s').click();
    await this.page.getByRole('option', { name: '1s', exact: true }).click();
    await expect(this.cadence('1s')).toHaveValue('1s');
  }

  async expectLiveTail() {
    await expect(this.page).toHaveURL(
      url =>
        url.pathname === `/search/${this.savedSearchId}` &&
        url.searchParams.get('isLive') === 'true' &&
        url.searchParams.get('refreshFrequency') === '1000',
    );
    await expect(this.cadence('1s')).toBeVisible();
    await expect(this.resumeLiveTail).toBeHidden();
  }

  async expectFixedWindow(window: SecuritySearchWindow) {
    await expect(this.page).toHaveURL(
      url =>
        url.pathname === `/search/${this.savedSearchId}` &&
        url.searchParams.get('isLive') === 'false' &&
        url.searchParams.get('from') === String(window.from) &&
        url.searchParams.get('to') === String(window.to),
    );
  }

  async pauseByExpanding(body: string): Promise<SecuritySearchWindow> {
    // Expanding a log is the user's explicit pause action in this UI.
    await this.rows
      .getByRole('row')
      .filter({ has: this.page.getByText(body, { exact: true }) })
      .getByRole('button', { name: 'Expand log details', exact: true })
      .click();
    await expect(this.resumeLiveTail).toBeVisible();
    const url = new URL(this.page.url());
    const window = {
      from: Number(url.searchParams.get('from')),
      to: Number(url.searchParams.get('to')),
    };
    expect(window.from).toBeGreaterThan(0);
    expect(window.to).toBeGreaterThan(window.from);
    await this.expectPaused(window);
    return window;
  }

  async expectPaused(window: SecuritySearchWindow) {
    await this.expectFixedWindow(window);
    await expect(this.resumeLiveTail).toBeVisible();
    await expect(this.cadence('1s')).toBeHidden();
  }

  async resume() {
    await this.resumeLiveTail.click();
    await this.expectLiveTail();
  }

  async setOffline(offline: boolean) {
    await this.page.context().setOffline(offline);
    await expect
      .poll(() => this.page.evaluate(() => navigator.onLine))
      .toBe(!offline);
  }

  async reconnectAndWaitForRows() {
    // Observe the real row query, not a histogram/metadata request, so paused
    // assertions run after reconnect has actually reached the managed backend.
    const recovered = this.page.waitForResponse(
      response => {
        const request = response.request();
        const query = request.postData() ?? '';
        return (
          /^\/api\/clickhouse-proxy\/?$/.test(
            new URL(response.url()).pathname,
          ) &&
          request.method() === 'POST' &&
          /\bBody\b/.test(query) &&
          /\bFORMAT\s+JSONCompactEachRowWithNamesAndTypes\s*$/i.test(query) &&
          response.ok()
        );
      },
      { timeout: 30000 },
    );
    await this.setOffline(false);
    const response = await recovered;
    expect(await response.finished()).toBeNull();
  }

  async attachScreenshot(testInfo: TestInfo, name: string) {
    const path = testInfo.outputPath(`${name}.png`);
    await this.page.screenshot({ fullPage: true, path });
    await testInfo.attach(name, {
      path,
      contentType: 'image/png',
    });
  }
}
