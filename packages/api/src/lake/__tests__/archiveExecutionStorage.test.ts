import { resolveArchiveExecutionStorage } from '@/lake/archiveExecutionStorage';
import * as managedConfig from '@/services/provisioning/managedProvisioningConfig';
import * as managedStorage from '@/services/provisioning/resolveManagedTeamStorage';

const legacy = {
  enabled: true,
  clickhouseUrl: 'https://legacy.example.test',
  clickhouseUser: 'legacy-configured-admin',
  clickhousePassword: 'legacy-secret',
  staleAfterMs: 30000,
  observationPrecisionMs: 1000,
};
describe('archive privileged execution storage', () => {
  afterEach(() => jest.restoreAllMocks());
  it('uses only the verified managed endpoint and physical database for a managed team', async () => {
    jest
      .spyOn(managedConfig, 'isManagedProvisioningConfigured')
      .mockReturnValue(true);
    const resolve = jest
      .spyOn(managedStorage, 'resolveManagedTeamStorage')
      .mockResolvedValue({
        host: 'https://fixed.example.test',
        database: 'owned_uuid_database',
        username: 'private-provisioner',
        password: 'private-admin-secret',
      });
    await expect(
      resolveArchiveExecutionStorage('owned-team', legacy, 'caller-db'),
    ).resolves.toEqual({
      database: 'owned_uuid_database',
      configuration: {
        ...legacy,
        clickhouseUrl: 'https://fixed.example.test',
        clickhouseUser: 'private-provisioner',
        clickhousePassword: 'private-admin-secret',
      },
    });
    expect(resolve).toHaveBeenCalledWith('owned-team');
  });
  it('fails closed when managed ownership cannot be verified despite a legacy configuration', async () => {
    jest
      .spyOn(managedConfig, 'isManagedProvisioningConfigured')
      .mockReturnValue(true);
    jest
      .spyOn(managedStorage, 'resolveManagedTeamStorage')
      .mockRejectedValue(new Error('ownership mismatch'));
    await expect(
      resolveArchiveExecutionStorage('foreign-team', legacy, 'default'),
    ).rejects.toThrow('ownership mismatch');
  });
  it('retains the explicitly configured unmanaged execution endpoint', async () => {
    jest
      .spyOn(managedConfig, 'isManagedProvisioningConfigured')
      .mockReturnValue(false);
    const resolve = jest.spyOn(managedStorage, 'resolveManagedTeamStorage');
    await expect(
      resolveArchiveExecutionStorage('legacy-team', legacy, 'configured_db'),
    ).resolves.toEqual({ configuration: legacy, database: 'configured_db' });
    expect(resolve).not.toHaveBeenCalled();
  });
});
