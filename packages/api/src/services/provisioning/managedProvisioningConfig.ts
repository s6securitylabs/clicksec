import { isAbsolute } from 'node:path';

import { z } from 'zod';

import {
  managedEndpoint,
  managedHost,
} from '@/services/clicksecManagedBindingSchemas';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';

const limits = z.strictObject({
  maxMemoryBytes: z
    .number()
    .int()
    .min(64 * 1024 * 1024)
    .max(16 * 1024 ** 3)
    .default(1024 ** 3),
  maxExecutionSeconds: z.number().int().min(1).max(120).default(30),
  maxConcurrentQueries: z.number().int().min(1).max(16).default(4),
  maxThreads: z.number().int().min(1).max(8).default(2),
  queriesPerHour: z.number().int().min(100).max(1_000_000).default(10_000),
});
export const managedProvisioningDefaultLimits = limits.parse({});
const schema = z.strictObject({
  version: z.literal(1),
  host: managedHost,
  endpoint: managedEndpoint,
  username: z.string().min(1),
  password: z.string().min(1),
  schemaDirectory: z.string().refine(isAbsolute),
  filesystem: z.literal('local-posix'),
  limits: limits.default({}),
});
export type ManagedProvisioningConfig = z.infer<typeof schema>;
export const isManagedProvisioningConfigured = () =>
  process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED != null ||
  process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE != null;

export async function getManagedProvisioningConfig(): Promise<ManagedProvisioningConfig> {
  if (process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED !== 'true')
    throw new Error('Managed team provisioning must be explicitly enabled');
  const file = process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE;
  if (!file)
    throw new Error('Managed team provisioning configuration unavailable');
  try {
    return schema.parse(JSON.parse(await readClicksecPrivateBindingFile(file)));
  } catch {
    throw new Error('Managed team provisioning configuration unavailable');
  }
}
