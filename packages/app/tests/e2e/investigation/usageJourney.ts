import { z } from 'zod';
import { expect, type Page } from '@playwright/test';

const storage = z.object({
  status: z.literal('available'),
  rows: z.string().regex(/^[0-9]+$/),
  compressedBytes: z.string().regex(/^[0-9]+$/),
  tables: z.array(z.object({ name: z.string() })).length(8),
});
const originals = z.object({
  status: z.literal('available'),
  bytes: z.string().regex(/^[0-9]+$/),
  originalVersions: z.literal(1),
  manifests: z.literal(1),
  scope: z.literal('published-native-original-versions'),
});
const estimate = z.object({
  amount: z.string().regex(/^[0-9]+\.[0-9]{6}$/),
  period: z.literal('30-day snapshot'),
});

/** Read the same physically overwritten archive through the actual owner UI. */
export async function verifyUsageThroughBrowser(
  page: Page,
  baseURL: string,
  originalBytes: string,
) {
  await page.goto(`${baseURL}/team`);
  const observed = page.waitForResponse(
    response =>
      response.url().endsWith('/api/governance/usage') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('tab', { name: 'Usage', exact: true }).click();
  const response = await observed;
  expect(response.status()).toBe(200);
  const snapshot = z
    .object({
      version: z.literal('clicksec.usage.v1'),
      hot: storage,
      archive: originals,
      estimates: z.object({
        currency: z.null(),
        hot: z.null(),
        archive: z.null(),
        complete: z.literal(false),
      }),
    })
    .parse(await response.json());
  expect(BigInt(snapshot.hot.rows)).toBe(3n);
  expect(BigInt(snapshot.hot.compressedBytes)).toBeGreaterThan(0n);
  expect(BigInt(snapshot.archive.bytes)).toBeGreaterThan(0n);
  expect(snapshot.archive.bytes).toBe(originalBytes);
  await expect(
    page.getByText('Published archive originals', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(/bytes across 1 original object versions/),
  ).toBeVisible();
  await expect(
    page.getByText('30-day snapshot estimate: Unknown', { exact: true }),
  ).toHaveCount(2);
  await page.getByLabel('Currency', { exact: true }).fill('USD');
  await page.getByLabel('Hot price per GiB per month').fill('1');
  await page.getByLabel('Archive price per GiB per month').fill('2');
  const priced = page.waitForResponse(
    response =>
      response.url().endsWith('/api/governance/usage') &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Update estimate' }).click();
  const updated = await priced;
  expect(updated.status()).toBe(200);
  z.object({
    hot: storage,
    archive: originals,
    prices: z.object({
      currency: z.literal('USD'),
      hotGiBMonth: z.literal('1'),
      archiveGiBMonth: z.literal('2'),
    }),
    estimates: z.object({
      currency: z.literal('USD'),
      hot: estimate,
      archive: estimate,
      complete: z.literal(false),
    }),
  }).parse(await updated.json());
  await expect(
    page.getByText(/^30-day snapshot estimate: [0-9]+\.[0-9]{6} USD$/),
  ).toHaveCount(2);
}

export async function verifyUsageDenied(page: Page, baseURL: string) {
  expect(
    (
      await page.request.post(`${baseURL}/api/governance/usage`, { data: {} })
    ).status(),
  ).toBe(403);
}
