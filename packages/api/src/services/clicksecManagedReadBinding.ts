import { z } from 'zod';

import {
  getManagedTenantBinding,
  isManagedTenantRegistryConfigured,
} from '@/services/clicksecManagedTenantBinding';
import { readClicksecPrivateBindingFile } from '@/services/clicksecPrivateBindingFile';
import { coreProfile } from '@/services/singleNodeHotContract';
import { getCoreReadBinding } from '@/services/singleNodeHotStorage';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);
const host = z.string().refine(value => {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.origin === value &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
});

const bindingSchema = z.strictObject({
  teamId: objectId,
  connectionId: objectId,
  database: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  host,
  username: z.string().min(1),
  password: z.string().min(1),
});
const bindingsSchema = z.strictObject({
  version: z.literal(1),
  teams: z.array(bindingSchema).min(1),
});

export type ClicksecManagedReadBinding = z.infer<typeof bindingSchema>;

export class ManagedReadBindingError extends Error {
  constructor() {
    // Parsing and filesystem errors may contain credentials or local paths.
    super('Managed ClickSec read binding unavailable');
    this.name = 'ManagedReadBindingError';
  }
}

export const isClicksecManagedReadConfigured = (): boolean =>
  coreProfile() ||
  isManagedTenantRegistryConfigured() ||
  process.env.CLICKSEC_MANAGED_READ_ENABLED != null ||
  process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE != null;

/** Only the API operator can enable this mode and mount its private mapping.
 * Re-read on each request so a removed, invalid or rotated file fails closed.
 * No client-facing model or route can modify this mapping.
 */
export async function getClicksecManagedReadBinding(
  teamId: string,
): Promise<ClicksecManagedReadBinding | undefined> {
  if (coreProfile()) {
    try {
      return await getCoreReadBinding(teamId);
    } catch {
      throw new ManagedReadBindingError();
    }
  }
  if (isManagedTenantRegistryConfigured()) {
    try {
      const tenant = await getManagedTenantBinding(teamId);
      return {
        teamId,
        connectionId: tenant.connectionId,
        database: tenant.database,
        host: tenant.host,
        ...tenant.active!.reader,
      };
    } catch {
      throw new ManagedReadBindingError();
    }
  }
  const enabled = process.env.CLICKSEC_MANAGED_READ_ENABLED;
  const path = process.env.CLICKSEC_MANAGED_READ_BINDINGS_FILE;
  if (!isClicksecManagedReadConfigured()) return undefined;
  if (enabled !== 'true' || !path) throw new ManagedReadBindingError();

  try {
    const contents = await readClicksecPrivateBindingFile(path);
    const parsed = bindingsSchema.parse(JSON.parse(contents));
    const teams = new Set<string>();
    const connections = new Set<string>();
    const databases = new Set<string>();
    const readers = new Set<string>();
    for (const binding of parsed.teams) {
      const databaseKey = `${binding.host}\0${binding.database}`;
      const readerKey = `${binding.host}\0${binding.username}`;
      if (
        teams.has(binding.teamId) ||
        connections.has(binding.connectionId) ||
        databases.has(databaseKey) ||
        readers.has(readerKey)
      )
        throw new ManagedReadBindingError();
      teams.add(binding.teamId);
      connections.add(binding.connectionId);
      databases.add(databaseKey);
      readers.add(readerKey);
    }
    const binding = parsed.teams.find(item => item.teamId === teamId);
    if (!binding) throw new ManagedReadBindingError();
    return binding;
  } catch {
    throw new ManagedReadBindingError();
  }
}
