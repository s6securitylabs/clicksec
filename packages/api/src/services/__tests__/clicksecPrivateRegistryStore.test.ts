import {
  loadPrivateRegistry,
  savePrivateRegistry,
} from '@/services/provisioning/privateRegistryStore';
import { createOwnedFileFixture } from '@/testSupport/ownedFileFixture';

it('publishes a private registry atomically and refuses to replace an unsafe existing file', async () => {
  const fixture = await createOwnedFileFixture('clicksec-private-store-');
  const file = fixture.path('registry.json');
  try {
    const empty = { version: 2 as const, revision: 0, teams: [] };
    await expect(loadPrivateRegistry(file)).resolves.toEqual(empty);
    await savePrivateRegistry(file, empty);
    expect((await fixture.stat(file)).mode & 0o777).toBe(0o600);
    await expect(loadPrivateRegistry(file)).resolves.toEqual(empty);
    await savePrivateRegistry(file, { ...empty, revision: 1 });
    expect(JSON.parse(await fixture.read(file)).revision).toBe(1);
    await fixture.chmod(file, 0o644);
    await expect(savePrivateRegistry(file, empty)).rejects.toThrow();
    expect(JSON.parse(await fixture.read(file)).revision).toBe(1);
  } finally {
    await fixture.close();
  }
});
