import { z } from 'zod';
import { expect, type Page } from '@playwright/test';

/** Signs up the first user through the real page and returns their team. */
export async function registerOwner(
  page: Page,
  baseURL: string,
  email: string,
) {
  const password = 'Owned-Product-Journey-20261006!';
  await page.goto(`${baseURL}/register`);
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Confirm Password', { exact: true }).fill(password);
  const registered = page.waitForResponse(response =>
    response.url().endsWith('/api/register/password'),
  );
  await page.getByRole('button', { name: /^(Create|Register)$/ }).click();
  expect((await registered).status()).toBe(200);
  const user = z
    .object({
      role: z.literal('owner'),
      team: z.object({ id: z.string().regex(/^[a-f0-9]{24}$/) }),
    })
    .parse(await (await page.request.get(`${baseURL}/api/me`)).json());
  return { password, teamId: user.team.id };
}
