import { z } from 'zod';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import type { GenuineArchiveAgeFixture } from '@/testSupport/genuineArchiveAgeFixture';

const ownedState = z.strictObject({
  owner: z.string(),
  running: z.literal(true),
});
const inspectOwnedState = async (name: string) =>
  (
    await execFile('docker', [
      'inspect',
      '--format',
      '{"owner":{{json (index .Config.Labels "clicksec.runtime.owner")}},"running":{{json .State.Running}}}',
      name,
    ])
  ).stdout;

/** Inspect only recorded resource names; never emit full container configuration
 * or credentials. This test-only setup guard supplies no storage expiry proof.
 */
export async function assertGenuineArchiveResourcesOwned(
  fixture: Pick<GenuineArchiveAgeFixture, 'containers'>,
  inspect: (name: string) => Promise<string> = inspectOwnedState,
) {
  try {
    const owner = z
      .string()
      .regex(/^clicksec-archive-\d+-[a-f0-9]{8}$/)
      .parse(fixture.containers.hot.slice(0, -3));
    if (
      fixture.containers.hot !== `${owner}-ch` ||
      fixture.containers.storage !== `${owner}-s3` ||
      fixture.containers.mongo !== `${owner}-mongo`
    )
      throw new Error('Changed recorded resources');
    for (const name of Object.values(fixture.containers)) {
      const observed = ownedState.parse(JSON.parse(await inspect(name)));
      if (observed.owner !== owner) throw new Error('Changed ownership');
    }
  } catch {
    throw new Error('Owned genuine archive resources are unavailable');
  }
}
