// Signed-in pictures of an install, all made-up data.
// usage: screenshots.mjs ADDRESS FOLDER
import { mkdirSync } from 'node:fs';

import { chromium } from '@playwright/test';

import { EMAIL, PASSWORD } from './fill.mjs';

const [address, folder] = process.argv.slice(2);
mkdirSync(folder, { recursive: true });
const browser = await chromium.launch({
  // An isolated copy keeps its old web address but has no port on this machine.
  // SEND_TO=IP:PORT takes the browser to the copy itself.
  args: process.env.SEND_TO
    ? [
        `--host-resolver-rules=MAP ${new URL(address).host} ${process.env.SEND_TO}`,
      ]
    : [],
});
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  await page.goto(`${address}/login`);
  await page.getByLabel('Email').fill(EMAIL);
  await page.locator('input[name=password]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.waitForURL(/\/search/);

  // Asked from inside the page, so that these also follow SEND_TO.
  const get = async path => {
    const body = await page.evaluate(
      async url => (await fetch(url)).json(),
      `/api${path}`,
    );
    return Array.isArray(body) ? body : body.data;
  };
  const named = async (path, name) => {
    const row = (await get(path)).find(item => item.name === name);
    if (!row) throw new Error(`${name} is not there`);
    return row._id ?? row.id;
  };
  const shoot = async (file, path, text, action) => {
    await page.goto(address + path);
    await page.getByText(text).first().waitFor();
    if (action) await action();
    // Charts load the newest hours first, so wait until nothing is being asked.
    await page.waitForLoadState('networkidle').catch(() => {
      console.log(`${file}: still loading after 30 seconds`);
    });
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${folder}/${file}.png` });
    console.log(`picture ${file}`);
  };
  const search = await named('/saved-search', 'Mail relay warnings');
  const dashboard = await named('/dashboards', 'Security overview');
  const detection = await named('/detections', 'Repeated failed sign-ins');
  const opened = await named('/cases', 'Failed sign-ins from one address');
  const range = `from=${Date.now() - 2 * 86_400_000}&to=${Date.now()}`;
  await shoot(
    '1-saved-search',
    `/search/${search}?${range}&isLive=false`,
    'made-up event',
  );
  await shoot(
    '2-dashboard',
    `/dashboards/${dashboard}?${range}`,
    'Errors by service',
  );
  await shoot(
    '3-detection',
    `/detections/${detection}`,
    'Findings and delivery',
    () => page.getByRole('tab', { name: 'Findings and delivery' }).click(),
  );
  await shoot('4-case', `/cases/${opened}`, 'Measured value');
  await shoot('5-collectors', '/fleet', 'gateway');
  await shoot('6-team', '/team', 'analyst@example.com');
} finally {
  await browser.close();
}
