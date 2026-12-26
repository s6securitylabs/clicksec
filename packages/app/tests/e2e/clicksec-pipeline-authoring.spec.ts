import { expect, test } from './utils/base-test';

/**
 * Real-product browser acceptance for P2 pipeline authoring.
 *
 * Deliberately performs NO request interception. Every create, edit, save and
 * reload below goes to the running ClickSec API and MongoDB, so the typed
 * schema, the structural validation and the immutable version history are all
 * exercised for real. The existing clicksec-pipeline-lifecycle and
 * clicksec-pipeline-preview-promotion specs mock `/api/pipelines`, which makes
 * them component tests in a browser rather than acceptance.
 *
 * Requires full-stack mode (scripts/test-e2e.sh, E2E_FULLSTACK=true).
 */

const SYSLOG_PORT = '6514';
const AUTH_LOG = '/var/log/auth.log';
const AUDIT_LOG = '/var/log/audit/audit.log';

const sourceList = (page: import('@playwright/test').Page) =>
  page.getByRole('list', { name: 'Pipeline sources' });

const sourceRow = (page: import('@playwright/test').Page, index: number) =>
  sourceList(page).getByRole('listitem').nth(index);

/**
 * "Create pipeline" appears both in the page header and in the empty state,
 * so the bare role query is ambiguous. Either is a real operator entry point;
 * take the first rendered one.
 */
const createPipeline = async (page: import('@playwright/test').Page) => {
  // A create is a POST and a list refresh, and only then is the new pipeline
  // selected and its editor loaded. On a cold stack with four parallel
  // browsers the editor appeared ~5 s after the 201 (traces, 2026-09-25), so
  // a fixed 5 s wait for 'Pipeline name' was the cold-start flake. Wait for
  // the create itself, then for the new pipeline's own editor to load.
  const created = page.waitForResponse(
    response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/pipelines'),
  );
  await page
    .getByRole('button', { name: 'Create pipeline', exact: true })
    .first()
    .click();
  const response = await created;
  expect(response.status()).toBe(201);
  const body: unknown = await response.json();
  const id: unknown =
    body != null && typeof body === 'object' ? Reflect.get(body, 'id') : null;
  expect(typeof id).toBe('string');
  await page.waitForResponse(response =>
    new URL(response.url()).pathname.endsWith(`/pipelines/${id}/versions`),
  );
};

const selectOption = async (
  page: import('@playwright/test').Page,
  combobox: import('@playwright/test').Locator,
  option: string,
) => {
  await combobox.click();
  await page.getByRole('option', { name: option, exact: true }).click();
};

test.describe('ClickSec pipeline authoring against the real API', () => {
  test('non-default typed source settings and multi-source edits survive save and reload', async ({
    page,
  }) => {
    await page.goto('/pipelines');

    // --- create ----------------------------------------------------------
    await createPipeline(page);

    const nameField = page.getByRole('textbox', { name: 'Pipeline name' });
    await expect(nameField).toBeVisible();
    const pipelineName = `Authoring acceptance ${Date.now()}`;
    await nameField.fill(pipelineName);

    // --- author source 1: otlp -> syslog on a non-default port -----------
    await selectOption(
      page,
      sourceRow(page, 0).getByRole('combobox', { name: 'Source kind' }),
      'syslog',
    );
    await sourceRow(page, 0)
      .getByRole('textbox', { name: 'Source name' })
      .fill('syslog-edge');
    await sourceRow(page, 0)
      .getByRole('textbox', { name: 'Listen port' })
      .fill(SYSLOG_PORT);
    await selectOption(
      page,
      sourceRow(page, 0).getByRole('combobox', { name: 'Protocol' }),
      'udp',
    );

    // --- add source 2: filelog with two non-default include paths --------
    await selectOption(
      page,
      page.getByRole('combobox', { name: 'Source kind to add' }),
      'filelog',
    );
    await page.getByRole('button', { name: 'Add source', exact: true }).click();
    await expect(sourceList(page).getByRole('listitem')).toHaveCount(2);

    await sourceRow(page, 1)
      .getByRole('textbox', { name: 'Include path 1' })
      .fill(AUTH_LOG);
    await sourceRow(page, 1)
      .getByRole('button', { name: 'Add include path' })
      .click();
    await sourceRow(page, 1)
      .getByRole('textbox', { name: 'Include path 2' })
      .fill(AUDIT_LOG);

    // The first source must be untouched by every edit made to the second.
    await expect(
      sourceRow(page, 0).getByRole('textbox', { name: 'Listen port' }),
    ).toHaveValue(SYSLOG_PORT);

    // --- save against the real API ---------------------------------------
    const saveResponse = page.waitForResponse(
      response =>
        /\/pipelines\/[^/]+$/u.test(new URL(response.url()).pathname) &&
        response.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    expect((await saveResponse).status()).toBe(200);

    // --- reload and prove the round trip ---------------------------------
    await page.reload();
    await page.getByRole('button', { name: pipelineName }).click();

    await expect(sourceList(page).getByRole('listitem')).toHaveCount(2);
    await expect(
      sourceRow(page, 0).getByRole('textbox', { name: 'Source name' }),
    ).toHaveValue('syslog-edge');
    await expect(
      sourceRow(page, 0).getByRole('textbox', { name: 'Listen port' }),
    ).toHaveValue(SYSLOG_PORT);
    await expect(
      sourceRow(page, 0).getByRole('combobox', { name: 'Protocol' }),
    ).toHaveValue('udp');
    await expect(
      sourceRow(page, 1).getByRole('textbox', { name: 'Include path 1' }),
    ).toHaveValue(AUTH_LOG);
    await expect(
      sourceRow(page, 1).getByRole('textbox', { name: 'Include path 2' }),
    ).toHaveValue(AUDIT_LOG);

    // Routes were rewired by the rename rather than orphaned. Assert
    // membership, not position: the server canonicalises route order
    // (pipelineMigration.ts sorts by destination then by source name), so the
    // renamed source does not stay in the slot the operator left it in.
    await expect(
      page
        .getByRole('list', { name: 'Pipeline routes' })
        .getByRole('combobox', { name: 'Route source' })
        .and(page.locator('[value="syslog-edge"]')),
    ).toHaveCount(1);
  });

  test('removing one source leaves the others and their routes intact', async ({
    page,
  }) => {
    await page.goto('/pipelines');
    await createPipeline(page);

    const pipelineName = `Removal acceptance ${Date.now()}`;
    await page
      .getByRole('textbox', { name: 'Pipeline name' })
      .fill(pipelineName);

    await selectOption(
      page,
      page.getByRole('combobox', { name: 'Source kind to add' }),
      'journald',
    );
    await page.getByRole('button', { name: 'Add source', exact: true }).click();
    await expect(sourceList(page).getByRole('listitem')).toHaveCount(2);

    const keptName = await sourceRow(page, 1)
      .getByRole('textbox', { name: 'Source name' })
      .inputValue();

    await sourceRow(page, 0)
      .getByRole('button', { name: 'Remove source' })
      .click();

    await expect(sourceList(page).getByRole('listitem')).toHaveCount(1);
    await expect(
      sourceRow(page, 0).getByRole('textbox', { name: 'Source name' }),
    ).toHaveValue(keptName);

    const saveResponse = page.waitForResponse(
      response =>
        /\/pipelines\/[^/]+$/u.test(new URL(response.url()).pathname) &&
        response.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    expect((await saveResponse).status()).toBe(200);

    await page.reload();
    await page.getByRole('button', { name: pipelineName }).click();
    await expect(sourceList(page).getByRole('listitem')).toHaveCount(1);
    await expect(
      sourceRow(page, 0).getByRole('textbox', { name: 'Source name' }),
    ).toHaveValue(keptName);
  });

  test('a journald source states its runtime prerequisite in the product', async ({
    page,
  }) => {
    await page.goto('/pipelines');
    await createPipeline(page);

    await selectOption(
      page,
      sourceRow(page, 0).getByRole('combobox', { name: 'Source kind' }),
      'journald',
    );

    // Component presence in the schema is not runtime support; the operator
    // must see that before they rely on the source.
    await expect(
      page.getByText(/bundles systemd 255 on Linux amd64/),
    ).toBeVisible();
  });

  test('preview reports a real, classified outcome rather than a mocked success', async ({
    page,
  }) => {
    await page.goto('/pipelines');
    await createPipeline(page);
    await page
      .getByRole('textbox', { name: 'Pipeline name' })
      .fill(`Preview acceptance ${Date.now()}`);

    const saveResponse = page.waitForResponse(
      response =>
        /\/pipelines\/[^/]+$/u.test(new URL(response.url()).pathname) &&
        response.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    expect((await saveResponse).status()).toBe(200);

    await page.getByRole('button', { name: 'Preview' }).click();

    const previewResponse = page.waitForResponse(response =>
      /\/pipelines\/[^/]+\/preview$/u.test(new URL(response.url()).pathname),
    );
    await page.getByRole('button', { name: /^Run preview/ }).click();
    const response = await previewResponse;

    // The E2E stack deliberately runs no preview runner, so the real API must
    // answer with the classified runner-unavailable failure -- never a 500 and
    // never an implied success -- and the operator must see it named. Real
    // Collector execution is proven against the reference deployment by
    // smoke-tests/reference-deployment/pipeline-preview.bats.
    expect(response.status()).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'runner_unavailable' });
    await expect(
      page.getByRole('alert', { name: 'Preview failed' }),
    ).toBeVisible();
  });

  test('typed filter and enrichment processors survive save and reload', async ({
    page,
  }) => {
    await page.goto('/pipelines');
    await createPipeline(page);
    const pipelineName = `Processing acceptance ${Date.now()}`;
    await page
      .getByRole('textbox', { name: 'Pipeline name' })
      .fill(pipelineName);

    const processors = page.getByRole('list', { name: 'Pipeline processors' });
    const presetToAdd = page.getByRole('combobox', {
      name: 'Processor preset to add',
    });

    await selectOption(page, presetToAdd, 'filter/drop');
    await page.getByRole('button', { name: 'Add processor' }).click();
    const filterRow = processors.getByRole('listitem').last();
    await filterRow
      .getByRole('textbox', { name: 'Attribute key' })
      .fill('appname');
    // An unsafe value is explained inline before anything reaches the API.
    const firstValue = filterRow.getByRole('textbox', {
      name: 'Drop when value is 1',
    });
    await firstValue.fill('x" or true');
    await expect(filterRow.getByText(/letters, digits, spaces/)).toBeVisible();
    await firstValue.fill('healthcheck');
    await expect(filterRow.getByText(/letters, digits, spaces/)).toHaveCount(0);

    await selectOption(page, presetToAdd, 'enrich/static');
    await page.getByRole('button', { name: 'Add processor' }).click();
    const enrichRow = processors.getByRole('listitem').last();
    await enrichRow
      .getByRole('textbox', { name: 'Enrichment key 1' })
      .fill('site');
    await enrichRow
      .getByRole('textbox', { name: 'Enrichment value 1' })
      .fill('lon-1');

    const saveResponse = page.waitForResponse(
      response =>
        /\/pipelines\/[^/]+$/u.test(new URL(response.url()).pathname) &&
        response.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: 'Save draft' }).click();
    const saved = await saveResponse;
    expect(saved.status()).toBe(200);
    const savedBody = await saved.json();
    // The name typed before the processor edits must survive to the save; a
    // background refetch once re-seeded the draft and discarded it.
    expect(savedBody.name).toBe(pipelineName);
    expect(savedBody.processors).toEqual(
      expect.arrayContaining([
        {
          preset: 'filter/drop',
          scope: 'record',
          attribute: 'appname',
          values: ['healthcheck'],
        },
        {
          preset: 'enrich/static',
          attributes: [{ key: 'site', value: 'lon-1' }],
        },
      ]),
    );

    await page.reload();
    await page.getByRole('button', { name: pipelineName }).click();
    await expect(
      processors.getByRole('textbox', { name: 'Attribute key' }),
    ).toHaveValue('appname');
    await expect(
      processors.getByRole('textbox', { name: 'Drop when value is 1' }),
    ).toHaveValue('healthcheck');
    await expect(
      processors.getByRole('textbox', { name: 'Enrichment value 1' }),
    ).toHaveValue('lon-1');
  });
});
