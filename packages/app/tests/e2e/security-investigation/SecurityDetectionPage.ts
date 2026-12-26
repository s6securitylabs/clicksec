import { z } from 'zod';
import { expect, type Page, type TestInfo } from '@playwright/test';

import {
  authorSecurityDetection,
  previewSecurityDetection,
  type SecurityDetectionContext,
} from './securityDetectionJourney';

/** Real owner-authored detection UI; fixture IPC never changes the definition. */
export class SecurityDetectionPage {
  private readonly page: Page;
  private readonly pageErrors: string[] = [];

  constructor(private readonly proof: SecurityDetectionContext) {
    this.page = proof.page;
    this.page.on('pageerror', error => {
      this.pageErrors.push(error.stack ?? error.message);
    });
  }

  async authorDisabledDraft(input: { name: string; predicate: string }) {
    const id = await authorSecurityDetection(this.proof, input);
    await expect(
      this.page.getByText('Disabled', { exact: true }),
    ).toBeVisible();
    await expect(
      this.page.getByLabel('First-stage predicate', { exact: true }),
    ).toHaveValue(input.predicate);
    return id;
  }

  async preview(id: string) {
    const response = await previewSecurityDetection(this.proof, id);
    expect(response.status()).toBe(200);
    const result = z
      .object({
        data: z
          .object({ evaluated: z.literal(1), wouldFireCount: z.literal(1) })
          .passthrough(),
      })
      .parse(await response.json()).data;
    await expect(
      this.page.getByText('1 windows evaluated · 1 would fire', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      this.page.getByRole('button', { name: 'Enable detection', exact: true }),
    ).toBeEnabled();
    return result;
  }

  async enable(id: string) {
    const enabled = this.page.waitForResponse(response =>
      response.url().endsWith(`/api/detections/${id}/enabled`),
    );
    await this.page
      .getByRole('button', { name: 'Enable detection', exact: true })
      .click();
    const response = await enabled;
    expect(response.status()).toBe(200);
    await expect(
      this.page.getByRole('button', { name: 'Disable detection', exact: true }),
    ).toBeVisible();
  }

  async showFindings(id: string, state: 'ALERT' | 'OK') {
    // A real navigation refetches rule state and history after fixture evaluation.
    await this.page.goto(`${this.proof.fixture.baseURL}/detections/${id}`);
    await expect(
      this.page.getByText(new RegExp(`^Version \\d+ · ${state}$`)),
    ).toBeVisible();
    await this.page
      .getByRole('tab', { name: 'Findings and delivery', exact: true })
      .click();
  }

  /** `announced`: the check that made this finding wrote a message about it. */
  async expectFinding(
    state: 'ALERT' | 'OK',
    count: number,
    announced = state === 'ALERT',
  ) {
    const finding = this.findingsPanel()
      .getByText(`All events · value ${count}`, { exact: true })
      .locator('..')
      .filter({ has: this.page.getByText(state, { exact: true }) });
    await expect(finding).toHaveCount(1);
    await expect(
      finding.getByText('This check wrote a message about it', { exact: true }),
    ).toHaveCount(announced ? 1 : 0);
  }

  /** Messages that the receiver accepted, in the list above the findings. */
  async expectSentMessages(count: number) {
    await expect(
      this.findingsPanel().getByText('Sent', { exact: true }),
    ).toHaveCount(count);
  }

  private findingsPanel() {
    return this.page.getByRole('tabpanel', {
      name: 'Findings and delivery',
      exact: true,
    });
  }

  async reloadAuthoredDefinition(input: { name: string; predicate: string }) {
    await this.page.reload();
    await this.page
      .getByRole('tab', { name: 'Definition and test', exact: true })
      .click();
    await expect(
      this.page.getByLabel('Detection name', { exact: true }),
    ).toHaveValue(input.name);
    await expect(
      this.page.getByLabel('First-stage predicate', { exact: true }),
    ).toHaveValue(input.predicate);
    await expect(
      this.page.getByRole('button', { name: 'Disable detection', exact: true }),
    ).toBeVisible();
  }

  async attachScreenshot(testInfo: TestInfo, stage: 'breach' | 'recovery') {
    const name = `security-detection-${stage}`;
    const path = testInfo.outputPath(`${name}.png`);
    await this.page.screenshot({ fullPage: true, path });
    await testInfo.attach(name, { path, contentType: 'image/png' });
  }

  expectNoPageErrors() {
    expect(
      this.pageErrors,
      'the authored trigger/recovery UI has no pageerrors',
    ).toEqual([]);
  }

  async attachPageErrors(testInfo: TestInfo) {
    await testInfo.attach('security-detection-pageerrors', {
      body: Buffer.from(JSON.stringify(this.pageErrors, null, 2)),
      contentType: 'application/json',
    });
  }
}
