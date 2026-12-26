import { DisplayType } from '@hyperdx/common-utils/dist/types';
import { expect, type Page, type TestInfo } from '@playwright/test';

import { DashboardPage } from '../page-objects/DashboardPage';

/** Actual dashboard UI, with absolute navigation for the fixture's context. */
export class SecurityDashboardPage extends DashboardPage {
  constructor(
    page: Page,
    private readonly baseURL: string,
    private readonly eventQueryMarker = 'security-investigation',
  ) {
    super(page);
  }

  override async goto() {
    await this.page.goto(`${this.baseURL}/dashboards`);
    await this.waitForLoaded();
    await this.expectSecurityBrand();
  }

  override async reload() {
    await this.page.reload();
    await this.waitForLoaded();
    await this.expectSecurityBrand();
  }

  async expectSecurityBrand() {
    await expect(
      this.appNav.getByRole('img', { name: 'ClickSec', exact: true }),
    ).toBeVisible();
    await expect(this.page.locator('html')).toHaveClass(
      /(^|\s)theme-clicksec(\s|$)/,
    );
  }

  get editor() {
    return this.page
      .getByRole('dialog')
      .filter({ has: this.chartEditor.saveBtn });
  }

  get live() {
    return this.page.getByRole('button', { name: 'Live', exact: true });
  }

  body(body: string) {
    return this.getTile(0)
      .getByTestId('search-results-table')
      .getByText(body, { exact: true });
  }

  previewBody(body: string) {
    return this.editor
      .getByTestId('search-results-table')
      .getByText(body, { exact: true });
  }

  private dashboardMutation(method: 'POST' | 'PATCH', id?: string) {
    const endpoint = `/api/dashboards${id ? `/${id}` : ''}`;
    return this.page.waitForResponse(
      response =>
        new URL(response.url()).pathname.replace(/\/$/, '') === endpoint &&
        response.request().method() === method,
      { timeout: 30000 },
    );
  }

  /** Arm before the UI action, including fast local responses. */
  private eventRowsResponse() {
    return this.page.waitForResponse(
      response => {
        const request = response.request();
        const sql = request.postData() ?? '';
        return (
          /^\/api\/clickhouse-proxy\/?$/.test(
            new URL(response.url()).pathname,
          ) &&
          request.method() === 'POST' &&
          !/^EXPLAIN\b/i.test(sql) &&
          /\bBody\b/.test(sql) &&
          sql.includes(this.eventQueryMarker) &&
          /\bFORMAT\s+JSONCompactEachRowWithNamesAndTypes\s*$/i.test(sql)
        );
      },
      { timeout: 30000 },
    );
  }

  async createSaved() {
    const saved = this.dashboardMutation('POST');
    await this.createNewDashboard();
    return saved;
  }

  async nameDashboard(currentName: string, newName: string) {
    const saved = this.dashboardMutation('PATCH', this.getCurrentDashboardId());
    await this.renameDashboard(currentName, newName);
    return saved;
  }

  async useRollingWindow() {
    // Apply AFTER a current-time fixture write so the preview's closed end
    // includes it. Fifteen minutes also includes the prepared INFO control row
    // and gives dashboard Live its real minimum (15s) refresh cadence.
    // Visible SSR markup is not proof that the controlled input is interactive.
    await this.timePicker.open();
    await this.timePicker.input.fill('Past 15m');
    await expect(this.timePicker.input).toHaveValue('Past 15m');
    await this.timePicker.input.press('Enter');
    await expect(this.page).toHaveURL(
      url =>
        Number(url.searchParams.get('to')) -
          Number(url.searchParams.get('from')) ===
        15 * 60000,
    );
  }

  async useFixedWindow(window: { from: number; to: number }) {
    const url = new URL(this.page.url());
    url.searchParams.set('from', String(window.from));
    url.searchParams.set('to', String(window.to));
    await this.page.goto(url.href);
    await this.waitForLoaded();
    await this.expectSecurityBrand();
    await expect(this.page).toHaveURL(
      value =>
        Number(value.searchParams.get('from')) === window.from &&
        Number(value.searchParams.get('to')) === window.to,
    );
  }

  async authorEventTile(
    name: string,
    sourceName: string,
    select: string,
    where: string,
  ) {
    await this.addTile();
    await expect(this.editor).toBeVisible();
    await this.chartEditor.setChartType(DisplayType.Search);
    await this.chartEditor.setChartName(name);
    await this.chartEditor.selectSource(sourceName);
    await expect(this.chartEditor.source).toHaveValue(sourceName);
    // The shared helper leaves an already-active option untouched; blur closes
    // its dropdown without accidentally deselecting the source.
    await this.chartEditor.nameInput.click();
    await this.editor.getByLabel('Query language', { exact: true }).click();
    await this.page.getByRole('option', { name: 'SQL', exact: true }).click();
    const editors = this.editor.locator('.cm-content[contenteditable="true"]');
    await expect(editors).toHaveCount(2);
    // insertText preserves quotes/brackets without CodeMirror auto-pairing.
    for (const [index, text] of [select, where].entries()) {
      await editors.nth(index).click();
      await this.page.keyboard.press('ControlOrMeta+A');
      await this.page.keyboard.insertText(text);
      // Blur each editor so its completion menu cannot cover the next editor.
      // Escape is not used because it also closes the modal.
      await this.chartEditor.nameInput.click();
    }
  }

  async editEventTile(name: string, select: string) {
    await this.editTile(0);
    await expect(this.editor).toBeVisible();
    await this.chartEditor.setChartName(name);
    const selectEditor = this.editor
      .locator('.cm-content[contenteditable="true"]')
      .first();
    await selectEditor.click();
    await this.page.keyboard.press('ControlOrMeta+A');
    await this.page.keyboard.insertText(select);
    await this.chartEditor.nameInput.click();
  }

  async runPreview() {
    const queried = this.eventRowsResponse();
    await this.chartEditor.runQuery(false);
    const response = await queried;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
  }

  async saveEventTile() {
    const saved = this.dashboardMutation('PATCH', this.getCurrentDashboardId());
    await this.saveTile();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    // The production mutation publishes its canonical enriched response before
    // the save callback closes the modal.
    await expect(this.editor).toBeHidden({ timeout: 30000 });
    return response;
  }

  async refreshManually() {
    await expect(this.live).toHaveAttribute('title', 'Enable auto-refresh');
    const queried = this.eventRowsResponse();
    await this.page.getByTitle('Refresh dashboard', { exact: true }).click();
    const response = await queried;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
  }

  async enableLive() {
    await this.live.click();
    await expect(this.live).toHaveAttribute('title', 'Disable auto-refresh');
  }

  async waitForLiveRows() {
    const response = await this.eventRowsResponse();
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
  }

  async attachScreenshot(testInfo: TestInfo) {
    const path = testInfo.outputPath('security-dashboard-live-success.png');
    await this.page.screenshot({ fullPage: true, path });
    await testInfo.attach('security-dashboard-live-success', {
      path,
      contentType: 'image/png',
    });
  }
}
