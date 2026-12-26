import { getManagedProvisioningConfig } from '@/services/provisioning/managedProvisioningConfig';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

it('requires explicit opt-in and strict server-private administration', async () => {
  const fixture = await createOwnedFileFixture('clicksec-provision-config-');
  const file = fixture.path('admin.json');
  process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE = file;
  try {
    await fixture.write(
      file,
      JSON.stringify({
        version: 1,
        host: 'http://127.0.0.1:8123',
        endpoint: 'tcp://127.0.0.1:9000',
        username: 'provisioner',
        password: 'server-private-password',
        schemaDirectory: '/etc/clicksec/schema',
        filesystem: 'local-posix',
      }),
      { mode: 0o600 },
    );
    await expect(getManagedProvisioningConfig()).rejects.toThrow(
      'explicitly enabled',
    );
    process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED = 'true';
    const config = await getManagedProvisioningConfig();
    expect(config.username).toBe('provisioner');
    expect(config.limits.maxExecutionSeconds).toBe(30);
    await fixture.write(
      file,
      JSON.stringify({ ...config, clientCredentials: { username: 'other' } }),
    );
    await expect(getManagedProvisioningConfig()).rejects.toThrow(
      'configuration unavailable',
    );
  } finally {
    delete process.env.CLICKSEC_MANAGED_PROVISIONING_ENABLED;
    delete process.env.CLICKSEC_MANAGED_PROVISIONING_CONFIG_FILE;
    await fixture.close();
  }
});
