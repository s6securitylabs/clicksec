import { expect, type Page, test } from '@playwright/test';

/**
 * SEC-01 through the browser: the operator logs in and finds, in the search
 * UI, the syslog stream an applied pipeline (filter + enrich + redact) just
 * shaped on the live edge. Driven by pipeline-syslog.bats with the run's
 * marker and the stream's fixed event-time window. Nothing is mocked. It
 * runs only under its own config, which the bats test skips (and says why)
 * when Playwright is unavailable; missing inputs fail rather than skip.
 */
const env = (name: string): string => {
  const value = process.env[name];
  if (value == null || value === '') throw new Error(`${name} is required`);
  return value;
};

/** Types a query into the search bar and submits it as an operator does. */
const search = async (page: Page, query: string) => {
  await page.getByTestId('search-input').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(query);
  // Close the field autocomplete so the submit is not taken as a pick.
  await page.keyboard.press('Escape');
  await page.getByTestId('search-submit-button').click();
  // The search page stores `where` percent-encoded inside the query string.
  await page.waitForURL(
    url => decodeURIComponent(url.searchParams.get('where') ?? '') === query,
  );
  const count = page.getByTestId('search-total-count');
  await expect(count).not.toContainText('···', { timeout: 60_000 });
  return count;
};

test('the applied pipeline stream is searchable in the browser', async ({
  page,
}) => {
  const marker = env('CLICKSEC_REFERENCE_STREAM_MARKER');
  const kept = env('CLICKSEC_REFERENCE_STREAM_KEPT');
  // The count widget renders a failed query as "0 Results", so a query error
  // must fail the test rather than pass as an empty result.
  const queryErrors: string[] = [];
  // (Handled fallbacks, such as the key-autocomplete rollup, log warnings.)
  page.on('console', message => {
    if (
      message.type() === 'error' &&
      message.text().includes('ClickHouseQueryError')
    ) {
      queryErrors.push(message.text().slice(0, 200));
    }
  });

  await page.goto('/login');
  await page.getByLabel('Email').fill(env('CLICKSEC_REFERENCE_EMAIL'));
  await page
    .getByLabel('Password', { exact: true })
    .fill(env('CLICKSEC_REFERENCE_PASSWORD'));
  await page.locator('[data-test-id="submit"]').click();
  await page.waitForURL(url => !url.pathname.startsWith('/login'), {
    timeout: 60_000,
  });

  // The stream's syslog timestamps are fixed, so open search on that window
  // as a shared link would; each query is typed into the search bar.
  await page.goto(
    `/search?from=${env('CLICKSEC_REFERENCE_STREAM_FROM_MS')}` +
      `&to=${env('CLICKSEC_REFERENCE_STREAM_TO_MS')}`,
  );
  await expect(page.getByTestId('source-selector')).toHaveValue('Logs');

  // Every kept line, enriched by the pipeline, and nothing else.
  const keptCount = await search(
    page,
    `LogAttributes.appname:"stream-app" LogAttributes.site:"ref-lab" "${marker}"`,
  );
  await expect(keptCount).toHaveText(`${kept} Results`);
  await expect(
    page.getByTestId('search-results-table').getByText(`${marker}-29`),
  ).toBeVisible();

  // Redaction reached the stored body the operator sees.
  const redacted = await search(page, `"${marker}-10 contact"`);
  await expect(redacted).toHaveText('1 Results');
  await expect(
    page.getByTestId('search-results-table').getByText(/contact \*\*\*\*/),
  ).toBeVisible();
  await expect(page.getByText('ops@example.com')).toHaveCount(0);

  // The filtered probe never arrived.
  const filtered = await search(
    page,
    `LogAttributes.appname:"noisy-probe" "${marker}"`,
  );
  await expect(filtered).toHaveText('0 Results');

  expect(queryErrors).toEqual([]);
});
