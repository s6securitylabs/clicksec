/**
 * Raw SQL dashboard tiles must show their answer, including a plain 0, and must
 * never show "N/A" or an empty table while they have no answer yet.
 */
import { Page, Request } from '@playwright/test';

import { DashboardPage } from '../page-objects/DashboardPage';
import { getApiUrl, getSources } from '../utils/api-helpers';
import { expect, test } from '../utils/base-test';

const TABLE_SQL = `SELECT number AS row_number, concat('row-', toString(number)) AS label FROM numbers(3) WHERE $__toTime_ms > $__fromTime_ms ORDER BY row_number`;
const numberSql = (value: number) =>
  `SELECT toUInt8(${value}) AS value WHERE $__toTime_ms > $__fromTime_ms`;

const isTileQuery = (request: Request) =>
  request.url().includes('/clickhouse-proxy') &&
  /toUInt8\([01]\) AS value|row_number|builder_total/.test(
    request.postData() ?? '',
  );

test.describe(
  'Raw SQL dashboard tile states',
  { tag: ['@dashboard', '@full-stack'] },
  () => {
    let dashboardPage: DashboardPage;
    let dashboardId: string;

    const tile = (page: Page, id: string) =>
      page.getByTestId(`dashboard-tile-${id}`);
    const numberIn = (page: Page, id: string) =>
      tile(page, id).getByTestId('number-chart-value');
    const waitingIn = (page: Page, id: string) =>
      tile(page, id).getByTestId('chart-waiting-state');
    const rowsIn = (page: Page, id: string) =>
      tile(page, id).locator('tbody tr[data-index]');

    const expectAnswers = async (page: Page) => {
      await expect(numberIn(page, 'zero')).toHaveText('0');
      await expect(numberIn(page, 'one')).toHaveText('1');
      await expect(rowsIn(page, 'table')).toHaveCount(3);
      await expect(tile(page, 'table')).toContainText('row-2');
    };

    test.beforeEach(async ({ page }) => {
      dashboardPage = new DashboardPage(page);
      const [source] = await getSources(page, 'log');
      const sql = (name: string, displayType: string, sqlTemplate: string) => ({
        name,
        configType: 'sql',
        displayType,
        sqlTemplate,
        connection: source.connection,
        source: source.id,
      });
      const response = await page.request.post(`${getApiUrl()}/dashboards`, {
        data: {
          name: `Raw SQL tile states ${Date.now()}`,
          tags: [],
          tiles: [
            {
              id: 'zero',
              x: 0,
              y: 0,
              w: 8,
              h: 4,
              config: sql('Zero', 'number', numberSql(0)),
            },
            {
              id: 'one',
              x: 8,
              y: 0,
              w: 8,
              h: 4,
              config: sql('One', 'number', numberSql(1)),
            },
            {
              id: 'builder',
              x: 16,
              y: 0,
              w: 8,
              h: 4,
              config: {
                name: 'Builder',
                displayType: 'number',
                source: source.id,
                select: [
                  {
                    aggFn: 'count',
                    aggCondition: '',
                    aggConditionLanguage: 'lucene',
                    valueExpression: '',
                    alias: 'builder_total',
                  },
                ],
                where: '',
                whereLanguage: 'lucene',
              },
            },
            {
              id: 'table',
              x: 0,
              y: 4,
              w: 24,
              h: 6,
              config: sql('Table', 'table', TABLE_SQL),
            },
            // The grid closes gaps, so a tall tile is what keeps the last one
            // out of sight until the page is scrolled.
            {
              id: 'spacer',
              x: 0,
              y: 10,
              w: 24,
              h: 40,
              config: {
                name: 'Spacer',
                displayType: 'markdown',
                markdown: 'Spacer',
                source: source.id,
                select: [],
                where: '',
              },
            },
            {
              id: 'below',
              x: 0,
              y: 50,
              w: 24,
              h: 4,
              config: sql('Below', 'number', numberSql(0)),
            },
          ],
        },
      });
      expect(response.ok(), await response.text()).toBe(true);
      dashboardId = (await response.json()).id;
    });

    test('shows 0, 1 and table rows, loads lower tiles on scroll, and keeps its answers on refresh', async ({
      page,
    }) => {
      await dashboardPage.gotoDashboard(dashboardId);
      await expectAnswers(page);
      await expect(numberIn(page, 'builder')).toHaveText(/^[\d,.]+$/);

      await test.step('A tile below the fold waits until it is seen', async () => {
        await expect(tile(page, 'below')).toContainText('Below');
        await expect(tile(page, 'below')).not.toBeInViewport();
        await expect(numberIn(page, 'below')).toHaveCount(0);
        await expect(waitingIn(page, 'below')).toHaveText(
          'Waiting to load data...',
        );
        await tile(page, 'below').scrollIntoViewIfNeeded();
        await expect(numberIn(page, 'below')).toHaveText('0');
      });

      await test.step('A new time range asks again and shows the new answer', async () => {
        const asked = page.waitForRequest(isTileQuery);
        await dashboardPage.timePicker.selectRelativeTime('Last 6 hours');
        await asked;
        await expectAnswers(page);
      });

      await test.step('Auto-refresh can be turned on without losing answers', async () => {
        await dashboardPage.toggleLiveMode();
        await expectAnswers(page);
        await expect(page.getByText('N/A', { exact: true })).toHaveCount(0);
      });
    });

    test('says it is waiting in a tab that is not drawn, then loads by itself', async ({
      page,
    }) => {
      // A browser reports nothing as visible until it draws the tab. Hold those
      // reports back, then release them as it does when the tab comes forward.
      await page.addInitScript(() => {
        const Native = window.IntersectionObserver;
        const held: (() => void)[] = [];
        let drawn = false;
        window.IntersectionObserver = class extends Native {
          constructor(
            callback: IntersectionObserverCallback,
            options?: IntersectionObserverInit,
          ) {
            super((entries, observer) => {
              if (drawn) callback(entries, observer);
              else held.push(() => callback(entries, observer));
            }, options);
          }
        };
        window.addEventListener('test:draw-tab', () => {
          drawn = true;
          held.splice(0).forEach(report => report());
        });
      });
      const tileQueries: string[] = [];
      page.on('request', request => {
        if (isTileQuery(request)) tileQueries.push(request.postData() ?? '');
      });
      let loads = 0;
      page.on('load', () => loads++);

      await dashboardPage.gotoDashboard(dashboardId);
      await expect(tile(page, 'zero')).toContainText('Zero');
      await expect(tile(page, 'table')).toContainText('Table');
      await expect(page.getByText('N/A', { exact: true })).toHaveCount(0);
      await expect(tile(page, 'table').locator('table')).toHaveCount(0);
      for (const id of ['zero', 'one', 'builder', 'table']) {
        await expect(waitingIn(page, id)).toHaveText('Waiting to load data...');
      }
      expect(tileQueries).toEqual([]);

      await page.evaluate(() =>
        window.dispatchEvent(new Event('test:draw-tab')),
      );
      await expectAnswers(page);
      expect(loads).toBe(1);
    });
  },
);
