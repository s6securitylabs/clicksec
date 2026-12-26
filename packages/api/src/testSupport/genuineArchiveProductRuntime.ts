import { lstat, rm, unlink } from 'node:fs/promises';

import mongoose from 'mongoose';
import { z } from 'zod';

import { execFile } from '@/__tests__/pipelineDeliveryLiveTestUtils';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';
import { loadGenuineArchiveAgeFixture } from '@/testSupport/genuineArchiveAgeFixture';
import { createGenuineArchiveExpiryRelay } from '@/testSupport/genuineArchiveExpiryRelay';
import { assertGenuineArchiveResourcesOwned } from '@/testSupport/genuineArchiveOwnership';
import { genuineArchiveRuntimeEnvironment } from '@/testSupport/genuineArchiveRuntimeEnvironment';
import { loadGenuineArchiveRuntimeState } from '@/testSupport/genuineArchiveRuntimeState';
import { investigationApiProcess } from '@/testSupport/investigationApiProcess';

/** Reuse the preserved owned storage and real packaged API. An early invocation
 * refuses before reading private credentials or starting any process. Closing
 * this harness preserves fixture storage; only verified cleanup removes it.
 */
export async function createGenuineArchiveProductRuntime() {
  const fixture = await loadGenuineArchiveAgeFixture();
  await assertGenuineArchiveResourcesOwned(fixture);
  const directory = await lstat(fixture.directory);
  const locatorPath = '/tmp/clicksec-expiry-aged-product-20261006.json';
  const locatorIdentity = await lstat(locatorPath);
  const retained = await loadGenuineArchiveRuntimeState(fixture);
  const relay = await createGenuineArchiveExpiryRelay(
    fixture.configuration.storageEndpoint,
    retained.relayPort,
  );
  const env = genuineArchiveRuntimeEnvironment(fixture, {
    apiPort: retained.apiPort,
    appPort: retained.appPort,
    opampPort: retained.opampPort,
    sessionSecret: retained.sessionSecret,
    relayEndpoint: relay.endpoint,
  });
  for (const key of Object.keys(process.env))
    if (key.startsWith('CLICKSEC_')) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, env);
  const api = investigationApiProcess(env, retained.apiPort, true);
  let cleanup: Promise<void> | undefined;
  const close = () =>
    (cleanup ??= api.stop().finally(async () => {
      await mongoose.disconnect();
      await relay.close();
    }));
  try {
    await mongoose.connect(fixture.mongoUri);
    await api.start();
    return {
      fixture,
      relay,
      apiPort: retained.apiPort,
      appPort: retained.appPort,
      crashApi: api.crash,
      restartApi: api.start,
      close,
      cleanupVerified: async () => {
        await close();
        await assertGenuineArchiveResourcesOwned(fixture);
        const current = await lstat(fixture.directory);
        const locator = await lstat(locatorPath);
        if (
          !current.isDirectory() ||
          current.ino !== directory.ino ||
          current.dev !== directory.dev ||
          !locator.isFile() ||
          locator.ino !== locatorIdentity.ino ||
          locator.dev !== locatorIdentity.dev
        )
          throw new Error('Owned genuine archive cleanup identity changed');
        const recorded = z
          .strictObject({
            directory: z.string(),
            descriptorPath: z.string(),
            eligibleAfter: z.string(),
            containers: z.strictObject({
              hot: z.string(),
              storage: z.string(),
              mongo: z.string(),
            }),
          })
          .parse(JSON.parse(await readClicksecPrivateBindingFile(locatorPath)));
        if (
          recorded.directory !== fixture.directory ||
          recorded.descriptorPath !==
            `${fixture.directory}/genuine-age-descriptor.json` ||
          recorded.eligibleAfter !== fixture.eligibleAfter ||
          JSON.stringify(recorded.containers) !==
            JSON.stringify(fixture.containers)
        )
          throw new Error('Owned genuine archive cleanup boundary changed');
        for (const name of Object.values(fixture.containers))
          await execFile('docker', ['rm', '-f', '-v', name]);
        await rm(fixture.directory, { recursive: true });
        await unlink(locatorPath);
      },
    };
  } catch {
    await close();
    throw new Error('Owned genuine archive runtime could not start');
  }
}
