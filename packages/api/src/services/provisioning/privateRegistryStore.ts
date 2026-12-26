import {
  type ManagedTenantRegistry,
  ManagedTenantRegistrySchema,
  readManagedTenantRegistry,
} from '@/services/clicksecManagedTenantBinding';
import {
  prepareClicksecPrivateBindingLock,
  validateClicksecPrivateParent,
  writeClicksecPrivateBindingFile,
} from '@/services/clicksecPrivateBindingFile';

const absent = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === 'ENOENT';

export async function loadPrivateRegistry(
  path: string,
): Promise<ManagedTenantRegistry> {
  try {
    return await readManagedTenantRegistry(path);
  } catch (error) {
    if (!absent(error)) throw error;
    await validateClicksecPrivateParent(path);
    return { version: 2, revision: 0, teams: [] };
  }
}

export async function savePrivateRegistry(
  path: string,
  value: ManagedTenantRegistry,
): Promise<void> {
  await writeClicksecPrivateBindingFile(
    path,
    JSON.stringify(ManagedTenantRegistrySchema.parse(value)),
  );
}
export const preparePrivateRegistryLock = prepareClicksecPrivateBindingLock;
