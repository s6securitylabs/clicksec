import { createInvestigationBrowserFixture } from './productFixture';

/** Private owned fixture control only. The child refuses early setup before
 * reading credentials; all expiry intent and reconciliation use the normal UI.
 */
export function createGenuineArchiveBrowserFixture() {
  return createInvestigationBrowserFixture({
    packagedApi: true,
    runner: 'genuine-expiry',
  });
}
