import { expect, type Page, test } from '@playwright/test';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const configureDevelopmentTools = (page: Page) =>
  page.addInitScript(
    origin => {
      // This script also runs in sandboxed frames, where localStorage is forbidden.
      if (window.top === window && window.location.origin === origin)
        window.localStorage.setItem('TanstackQueryDevtools.open', 'false');
    },
    new URL(env('CLICKSEC_REFERENCE_BASE_URL')).origin,
  );

// Real login and runtime data; never retain authentication traces or password screenshots.
test.use({ trace: 'off', screenshot: 'off' });
test('live rollout updates the open agent details panel', async ({
  page,
}, testInfo) => {
  test.setTimeout(540_000);
  page.setDefaultTimeout(30_000);
  const uid = env('CLICKSEC_REFERENCE_AGENT_UID');
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.name));
  await configureDevelopmentTools(page);
  await page.goto('/login', { timeout: 120_000 });
  await page.getByLabel('Email').fill(env('CLICKSEC_REFERENCE_EMAIL'));
  await page
    .getByLabel('Password', { exact: true })
    .fill(env('CLICKSEC_REFERENCE_PASSWORD'));
  await page.locator('[data-test-id="submit"]').click();
  await page.waitForURL(url => !url.pathname.startsWith('/login'), {
    timeout: 120_000,
  });
  await page.goto('/fleet', { timeout: 120_000 });
  const row = page.getByRole('row').filter({ hasText: uid });
  await expect(row).toContainText('Verified for offered config', {
    timeout: 120_000,
  });
  await page.getByLabel('Label equals (key)').fill('compose-service');
  await page
    .getByLabel('Label equals (value)')
    .fill(env('CLICKSEC_REFERENCE_AGENT_LABEL'));
  await page.getByLabel('Target config version').fill('2');
  await page
    .getByRole('textbox', { name: 'Reason', exact: true })
    .fill('Browser verified selected runtime rollout');
  await page
    .getByRole('button', { name: 'Preview rollout', exact: true })
    .click();
  await expect(
    page.getByText('1 agents affected', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Start rollout', exact: true })
    .click();
  const confirm = page.getByRole('button', {
    name: 'Confirm start for 1 agents',
    exact: true,
  });
  await expect(confirm).toBeEnabled();
  console.log('CLICKSEC_FLEET_PREVIEW_READY');
  await expect(confirm).toBeDisabled({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(
    page.getByText('Preview expired', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Preview rollout', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Start rollout', exact: true })
    .click();
  await confirm.click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await row.getByRole('button', { name: `View details for ${uid}` }).click();
  const drawer = page.getByRole('dialog');
  const field = (label: string) =>
    drawer.getByText(label, { exact: true }).locator('..');
  await expect(field('Desired config version')).toContainText('2', {
    timeout: 120_000,
  });
  await expect(field('Offered config version')).toContainText('1', {
    timeout: 30_000,
  });
  console.log('CLICKSEC_FLEET_DRAWER_READY');
  await expect(field('Offered config version')).toContainText('2', {
    timeout: 120_000,
  });
  await expect(field('Health proof')).toContainText(
    'Verified for offered config',
    { timeout: 120_000 },
  );
  await expect(field('Remote config')).toContainText('APPLIED');
  await page.screenshot({
    path: testInfo.outputPath('fleet-desktop.png'),
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Close agent details' }).click();
  await expect(
    page.getByText('No active rollout', { exact: true }),
  ).toBeVisible({ timeout: 120_000 });
  await page.getByRole('button', { name: 'Load latest image intent' }).click();
  await page.getByLabel('Image repository').fill('clicksec-p3-p4-collector');
  await page
    .getByLabel('Immutable image digest')
    .fill(env('CLICKSEC_SUPERVISOR_RUNTIME_IMAGE'));
  await page.getByLabel('Expected service version').fill('0.167.0');
  await page
    .getByLabel('Image change reason')
    .fill('Review local image intent without actuation');
  const saveImage = page.getByRole('button', { name: 'Save reference image' });
  for (const version of [4, 5]) {
    const [response] = await Promise.all([
      page.waitForResponse(
        response =>
          response.url().endsWith('/fleet-config') &&
          response.request().method() === 'PUT',
      ),
      saveImage.click(),
    ]);
    expect(response.status()).toBe(200);
    expect((await response.json()).version).toBe(version);
    await expect(
      page.getByText(`Reference image intent saved at version ${version}.`, {
        exact: false,
      }),
    ).toBeVisible();
    await expect(saveImage).toBeEnabled();
    await expect(
      page.getByText('Fleet configuration changed', { exact: true }),
    ).toHaveCount(0);
  }
  await page.screenshot({
    path: testInfo.outputPath('fleet-image-saved.png'),
    fullPage: true,
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(row).toContainText('Desired 2 · Offered 2');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await row.getByRole('button', { name: `View details for ${uid}` }).click();
  await drawer
    .getByText('Configuration evidence', { exact: true })
    .scrollIntoViewIfNeeded();
  await expect(field('Health proof')).toContainText(
    'Verified for offered config',
  );
  const copyLabel = drawer
    .getByRole('button', { name: 'Copy Offered hash' })
    .locator('.mantine-Button-label');
  expect(
    await copyLabel.evaluate(label => label.scrollWidth <= label.clientWidth),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('fleet-mobile.png'),
    fullPage: true,
  });
  expect(pageErrors).toEqual([]);
});
