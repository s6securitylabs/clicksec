import { expect, type Page } from '@playwright/test';

/** Check rendered semantics and actual keyboard interaction without interception. */
export async function verifySecurityNavigation(page: Page) {
  const main = page.getByRole('main');
  await expect(main).toHaveCount(1);
  await expect(main).toBeVisible();
  const skip = page.getByRole('link', { name: 'Skip to content', exact: true });
  await page.keyboard.press('Tab');
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(main).toBeFocused();

  const nav = page.getByTestId('app-nav');
  const labels = [
    'Alerts',
    'Search',
    'Saved searches',
    'Detections',
    'Investigations',
    'Dashboards',
  ];
  const expectLinks = async () => {
    for (const label of labels) {
      // The number of firing alerts may follow the name.
      const link = nav.getByRole('link', { name: new RegExp(`^${label}\\b`) });
      await expect(link).toBeVisible();
    }
    for (const group of ['Watch', 'Explore', 'Collect'])
      await expect(nav.getByRole('group', { name: group })).toBeVisible();
  };
  await expectLinks();

  const toggle = nav.getByTestId('nav-toggle');
  await expect(toggle).toHaveAccessibleName('Collapse the menu');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAccessibleName('Open the menu');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expectLinks();

  // An icon says its name when the keyboard reaches it.
  await nav.getByTestId('nav-link-detections').focus();
  await expect(
    page.getByRole('tooltip', { name: 'Detections', exact: true }),
  ).toBeVisible();

  await page.keyboard.press('Control+b');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}
