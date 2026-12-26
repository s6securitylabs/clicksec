jest.mock('@/services/provisioning/managedProvisioningRuntime', () => ({
  setupManagedTeam: jest.fn(),
}));
jest.mock('@/services/provisioning/managedProvisioningConfig', () => ({
  isManagedProvisioningConfigured: jest.fn(),
}));
jest.mock('@/controllers/connection', () => ({
  createConnection: jest.fn(),
  getConnections: jest.fn(),
}));
jest.mock('@/controllers/sources', () => ({
  createSource: jest.fn(),
  getSources: jest.fn(),
  updateSource: jest.fn(),
}));

import { getConnections } from '@/controllers/connection';
import { isManagedProvisioningConfigured } from '@/services/provisioning/managedProvisioningConfig';
import { setupManagedTeam } from '@/services/provisioning/managedProvisioningRuntime';
import { setupTeamDefaults } from '@/setupDefaults';

beforeEach(() => {
  jest.clearAllMocks();
});
it('runs server-owned provisioning before any unmanaged default seeding', async () => {
  jest.mocked(isManagedProvisioningConfigured).mockReturnValue(true);
  await setupTeamDefaults('507f1f77bcf86cd799439011');
  expect(setupManagedTeam).toHaveBeenCalledWith('507f1f77bcf86cd799439011');
  expect(getConnections).not.toHaveBeenCalled();
});
it('propagates provisioning failure for recoverable managed setup', async () => {
  jest.mocked(isManagedProvisioningConfigured).mockReturnValue(true);
  jest
    .mocked(setupManagedTeam)
    .mockRejectedValueOnce(new Error('Managed provisioning unavailable'));
  await expect(setupTeamDefaults('507f1f77bcf86cd799439011')).rejects.toThrow(
    'Managed provisioning unavailable',
  );
  expect(getConnections).not.toHaveBeenCalled();
});
