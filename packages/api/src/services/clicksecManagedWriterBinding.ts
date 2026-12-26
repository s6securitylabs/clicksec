import { z } from 'zod';

import type { CollectorWriter } from '@/pipelines/baseline';
import {
  getManagedTenantBinding,
  isManagedTenantRegistryConfigured,
} from '@/services/clicksecManagedTenantBinding';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';
import { coreProfile } from '@/services/singleNodeHotContract';
import { getCoreWriterBinding } from '@/services/singleNodeHotStorage';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const endpoint = z.string().refine(value => {
  try {
    const parsed = new URL(value);
    const reservedOptions = new Set(['database', 'password', 'username']);
    return (
      parsed.protocol === 'tcp:' &&
      parsed.hostname.length > 0 &&
      parsed.port.length > 0 &&
      parsed.username === '' &&
      parsed.password === '' &&
      (parsed.pathname === '' || parsed.pathname === '/') &&
      parsed.hash === '' &&
      [...parsed.searchParams.keys()].every(
        key => !reservedOptions.has(key.toLowerCase()),
      )
    );
  } catch {
    return false;
  }
});

const bindingSchema = z.strictObject({
  teamId: objectId,
  database: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  endpoint,
  username: z.string().min(1),
  password: z.string().min(1),
});
const bindingsSchema = z.strictObject({
  version: z.literal(1),
  teams: z.array(bindingSchema).min(1),
});

export type ClicksecManagedWriterBinding = z.infer<typeof bindingSchema>;

export class ManagedWriterBindingError extends Error {
  constructor() {
    super('Managed ClickSec writer binding unavailable');
    this.name = 'ManagedWriterBindingError';
  }
}

export const isClicksecManagedWriterConfigured = (): boolean =>
  coreProfile() ||
  isManagedTenantRegistryConfigured() ||
  process.env.CLICKSEC_MANAGED_WRITER_ENABLED != null ||
  process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE != null;

const storageEndpointKey = (value: string): string => {
  const parsed = new URL(value);
  const hostname = parsed.hostname.endsWith('.')
    ? parsed.hostname.slice(0, -1)
    : parsed.hostname;
  return `${parsed.protocol}//${hostname.toLowerCase()}:${parsed.port}`;
};

/** Re-read the private mapping for every offer so removal and rotation refuse
 * stale delivery. Client models and requests cannot change this mapping.
 */
export async function getClicksecManagedWriterBinding(
  teamId: string,
): Promise<(ClicksecManagedWriterBinding & CollectorWriter) | undefined> {
  if (coreProfile()) {
    try {
      return await getCoreWriterBinding(teamId);
    } catch {
      throw new ManagedWriterBindingError();
    }
  }
  if (isManagedTenantRegistryConfigured()) {
    try {
      const tenant = await getManagedTenantBinding(teamId);
      return {
        teamId,
        database: tenant.database,
        endpoint: tenant.endpoint,
        ...tenant.active!.writer,
      };
    } catch {
      throw new ManagedWriterBindingError();
    }
  }
  const enabled = process.env.CLICKSEC_MANAGED_WRITER_ENABLED;
  const path = process.env.CLICKSEC_MANAGED_WRITER_BINDINGS_FILE;
  if (!isClicksecManagedWriterConfigured()) return undefined;
  if (enabled !== 'true' || !path) throw new ManagedWriterBindingError();

  try {
    const contents = await readClicksecPrivateBindingFile(path);
    const parsed = bindingsSchema.parse(JSON.parse(contents));
    const teams = new Set<string>();
    const databases = new Set<string>();
    const writers = new Set<string>();
    for (const binding of parsed.teams) {
      const storage = storageEndpointKey(binding.endpoint);
      const databaseKey = `${storage}\0${binding.database}`;
      const writerKey = `${storage}\0${binding.username}`;
      if (
        teams.has(binding.teamId) ||
        databases.has(databaseKey) ||
        writers.has(writerKey)
      )
        throw new ManagedWriterBindingError();
      teams.add(binding.teamId);
      databases.add(databaseKey);
      writers.add(writerKey);
    }
    const binding = parsed.teams.find(item => item.teamId === teamId);
    if (!binding) throw new ManagedWriterBindingError();
    return binding;
  } catch {
    throw new ManagedWriterBindingError();
  }
}
