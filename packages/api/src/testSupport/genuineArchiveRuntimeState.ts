import { createHash, randomUUID } from 'node:crypto';

import { z } from 'zod';

import { availablePort } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import {
  readClicksecPrivateBindingFile,
  writeClicksecPrivateBindingFile,
} from '@/services/clicksecPrivateBindingFile';
import type { GenuineArchiveAgeFixture } from '@/testSupport/genuineArchiveAgeFixture';

type Owner = Pick<
  GenuineArchiveAgeFixture,
  'directory' | 'teamId' | 'pipelineId' | 'manifests'
>;
const port = z.number().int().min(1).max(65535);
const state = z
  .strictObject({
    version: z.literal('clicksec.genuine-expiry-runtime.v1'),
    ownerHash: z.string().regex(/^[a-f0-9]{64}$/),
    apiPort: port,
    appPort: port,
    opampPort: port,
    relayPort: port,
    sessionSecret: z.string().uuid(),
  })
  .refine(
    value =>
      new Set([value.apiPort, value.appPort, value.opampPort, value.relayPort])
        .size === 4,
  );

/** Fixture-only restart identity. These private ports never supply expiry
 * authority; the normal API observes storage and owns every destructive step.
 */
export async function loadGenuineArchiveRuntimeState(
  owner: Owner,
  ports = {
    read: readClicksecPrivateBindingFile,
    write: writeClicksecPrivateBindingFile,
    port: availablePort,
  },
) {
  try {
    z.string()
      .regex(/^\/tmp\/clicksec-native-archive-[a-zA-Z0-9]+$/)
      .parse(owner.directory);
    const path = `${owner.directory}/genuine-runtime-state.json`;
    const ownerHash = createHash('sha256')
      .update(
        JSON.stringify({
          teamId: owner.teamId,
          pipelineId: owner.pipelineId,
          manifests: [...owner.manifests].sort((left, right) =>
            left.table.localeCompare(right.table),
          ),
        }),
      )
      .digest('hex');
    let encoded: string | undefined;
    try {
      encoded = await ports.read(path);
    } catch (error) {
      if (
        !(
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'ENOENT'
        )
      )
        throw error;
    }
    if (encoded !== undefined) {
      const retained = state.parse(JSON.parse(encoded));
      if (retained.ownerHash !== ownerHash)
        throw new Error('Changed fixture identity');
      return retained;
    }
    const created = state.parse({
      version: 'clicksec.genuine-expiry-runtime.v1',
      ownerHash,
      apiPort: await ports.port(),
      appPort: await ports.port(),
      opampPort: await ports.port(),
      relayPort: await ports.port(),
      sessionSecret: randomUUID(),
    });
    await ports.write(path, JSON.stringify(created));
    return created;
  } catch {
    throw new Error('Owned mature archive process state is unavailable');
  }
}
