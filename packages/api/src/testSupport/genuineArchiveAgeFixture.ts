import { z } from 'zod';

import { ArchiveTableSchema } from '@/lake/archiveSignals';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';

const fixtureDirectory = z
  .string()
  .regex(/^\/tmp\/clicksec-native-archive-[a-zA-Z0-9]+$/);
const containers = z
  .strictObject({
    hot: z.string().regex(/^clicksec-archive-\d+-[a-f0-9]{8}-ch$/),
    storage: z.string().regex(/^clicksec-archive-\d+-[a-f0-9]{8}-s3$/),
    mongo: z.string().regex(/^clicksec-archive-\d+-[a-f0-9]{8}-mongo$/),
  })
  .refine(
    value =>
      value.hot.slice(0, -3) === value.storage.slice(0, -3) &&
      value.hot.slice(0, -3) === value.mongo.slice(0, -6),
  );
const shared = {
  directory: fixtureDirectory,
  containers,
  eligibleAfter: z.string().datetime(),
};
const locatorSchema = z
  .strictObject({
    ...shared,
    descriptorPath: z.string(),
  })
  .refine(
    value =>
      value.descriptorPath === `${value.directory}/genuine-age-descriptor.json`,
  );
const privateText = z.string().min(1).max(8192);
const endpoint = z
  .string()
  .url()
  .refine(value => {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      Number(url.port) > 0 &&
      Number(url.port) <= 65535 &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  });
const environmentKeys = z.enum([
  'CLICKSEC_MANAGED_PROVISIONING_ENABLED',
  'CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE',
  'CLICKSEC_MANAGED_TENANT_BINDINGS_FILE',
  'CLICKSEC_ARCHIVE_WORKER_ENABLED',
  'CLICKSEC_ARCHIVE_COHORT_SECRET',
  'CLICKSEC_LAKE_CLICKHOUSE_URL',
  'CLICKSEC_LAKE_CLICKHOUSE_USER',
  'CLICKSEC_LAKE_CLICKHOUSE_PASSWORD',
  'CLICKSEC_LAKE_STORAGE_ENDPOINT',
  'CLICKSEC_LAKE_STORAGE_BUCKET',
  'CLICKSEC_LAKE_STORAGE_ACCESS_KEY',
  'CLICKSEC_LAKE_STORAGE_SECRET_KEY',
]);
const descriptorSchema = z
  .strictObject({
    ...shared,
    version: z.literal('clicksec.genuine-age-fixture.v1'),
    configuration: z.strictObject({
      enabled: z.literal(true),
      clickhouseUrl: endpoint,
      clickhouseUser: privateText,
      clickhousePassword: privateText,
      storageEndpoint: endpoint,
      storageBucket: privateText,
      storageAccessKey: privateText,
      storageSecretKey: privateText,
      staleAfterMs: z.number().int().positive(),
      observationPrecisionMs: z.number().int().positive(),
    }),
    mongoUri: privateText,
    teamId: z.string().regex(/^[a-f0-9]{24}$/),
    actor: z.strictObject({
      userId: z.string().regex(/^[a-f0-9]{24}$/),
      email: z.string().email(),
    }),
    pipelineId: z.string().regex(/^[a-f0-9]{24}$/),
    destinationId: z.string().uuid(),
    manifests: z
      .array(
        z.strictObject({
          table: ArchiveTableSchema,
          manifestId: z.string().uuid(),
          originals: z
            .array(
              z.strictObject({
                key: privateText,
                versionId: privateText,
                lastModified: privateText,
                storageDate: privateText,
              }),
            )
            .min(1)
            .max(32),
        }),
      )
      .length(7),
    credentials: z.strictObject({
      email: z.string().email(),
      password: privateText,
    }),
    environment: z.record(environmentKeys, privateText),
  })
  .refine(value => {
    const mongo = new URL(value.mongoUri);
    return (
      new Set(value.manifests.map(manifest => manifest.table)).size === 7 &&
      new Set(value.manifests.map(manifest => manifest.manifestId)).size ===
        7 &&
      value.credentials.email === value.actor.email &&
      mongo.protocol === 'mongodb:' &&
      mongo.hostname === '127.0.0.1' &&
      Number(mongo.port) > 0 &&
      !mongo.username &&
      !mongo.password &&
      mongo.pathname === `/${value.containers.hot.slice(0, -3)}` &&
      mongo.search === '?replicaSet=archiveProof' &&
      value.environment.CLICKSEC_MANAGED_PROVISIONING_ENABLED === 'true' &&
      value.environment.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE ===
        `${value.directory}/managed-admin.json` &&
      value.environment.CLICKSEC_MANAGED_TENANT_BINDINGS_FILE ===
        `${value.directory}/registry.json`
    );
  });

export type GenuineArchiveAgeFixture = z.infer<typeof descriptorSchema>;

/** Test-only ownership/setup guard. Eligibility here never supplies physical
 * expiry authority: the normal API must freshly observe signed storage clocks.
 * The default reader verifies private descriptors and refuses symlink parents.
 */
export async function loadGenuineArchiveAgeFixture(
  ports: {
    read(path: string): Promise<string>;
    now(): number;
  } = { read: readClicksecPrivateBindingFile, now: Date.now },
) {
  let locator: z.infer<typeof locatorSchema>;
  try {
    locator = locatorSchema.parse(
      JSON.parse(
        await ports.read('/tmp/clicksec-expiry-aged-product-20261006.json'),
      ),
    );
  } catch {
    throw new Error('Genuine archive age locator is unavailable');
  }
  if (ports.now() < Date.parse(locator.eligibleAfter))
    throw new Error('Genuine archive age fixture is not yet eligible');
  try {
    const descriptor = descriptorSchema.parse(
      JSON.parse(await ports.read(locator.descriptorPath)),
    );
    if (
      descriptor.directory !== locator.directory ||
      descriptor.eligibleAfter !== locator.eligibleAfter ||
      JSON.stringify(descriptor.containers) !==
        JSON.stringify(locator.containers)
    )
      throw new Error('Changed setup boundary');
    return descriptor;
  } catch {
    throw new Error('Genuine archive age descriptor is unavailable');
  }
}
