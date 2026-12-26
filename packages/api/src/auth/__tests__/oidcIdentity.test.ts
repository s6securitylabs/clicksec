import { resolveOidcIdentity } from '@/auth/oidcIdentity';

const existingUser = { id: 'user-1', team: 'team-1' };

const claims = {
  email: 'admin@example.com',
  email_verified: true,
  iss: 'https://id.example.com/realms/clicksec',
  name: 'ClickSec Admin',
  sub: 'keycloak-user-1',
};

describe('OIDC identity resolution', () => {
  it('uses issuer and subject for an existing identity without requiring email claims', async () => {
    const findByIdentity = jest.fn().mockResolvedValue(existingUser);
    const linkByEmail = jest.fn();

    await expect(
      resolveOidcIdentity(
        { iss: claims.iss, sub: claims.sub },
        { bootstrapEmail: undefined, findByIdentity, linkByEmail },
      ),
    ).resolves.toBe(existingUser);

    expect(findByIdentity).toHaveBeenCalledWith(claims.iss, claims.sub);
    expect(linkByEmail).not.toHaveBeenCalled();
  });

  it('refuses an unknown identity when no bootstrap account is configured', async () => {
    await expect(
      resolveOidcIdentity(claims, {
        bootstrapEmail: undefined,
        findByIdentity: jest.fn().mockResolvedValue(null),
        linkByEmail: jest.fn(),
      }),
    ).rejects.toMatchObject({ code: 'not_provisioned' });
  });

  it('links the exact verified bootstrap email to the immutable identity', async () => {
    const linkByEmail = jest.fn().mockResolvedValue(existingUser);

    await expect(
      resolveOidcIdentity(claims, {
        bootstrapEmail: 'ADMIN@example.com',
        findByIdentity: jest.fn().mockResolvedValue(null),
        linkByEmail,
      }),
    ).resolves.toBe(existingUser);

    expect(linkByEmail).toHaveBeenCalledWith({
      email: 'admin@example.com',
      issuer: claims.iss,
      name: claims.name,
      subject: claims.sub,
    });
  });

  it.each([
    [{ ...claims, email_verified: false }, 'email_not_verified'],
    [{ ...claims, email: 'someone-else@example.com' }, 'email_mismatch'],
    [{ ...claims, email: undefined }, 'email_mismatch'],
  ] as const)('refuses an unsafe bootstrap claim set', async (input, code) => {
    await expect(
      resolveOidcIdentity(input, {
        bootstrapEmail: claims.email,
        findByIdentity: jest.fn().mockResolvedValue(null),
        linkByEmail: jest.fn(),
      }),
    ).rejects.toMatchObject({ code });
  });

  it('refetches the identity when a concurrent callback wins the link race', async () => {
    const findByIdentity = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingUser);

    await expect(
      resolveOidcIdentity(claims, {
        bootstrapEmail: claims.email,
        findByIdentity,
        linkByEmail: jest.fn().mockResolvedValue(null),
      }),
    ).resolves.toBe(existingUser);

    expect(findByIdentity).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ ...claims, iss: '' }, 'missing_issuer'],
    [{ ...claims, sub: '' }, 'missing_subject'],
  ] as const)('requires stable OIDC identity claims', async (input, code) => {
    await expect(
      resolveOidcIdentity(input, {
        bootstrapEmail: claims.email,
        findByIdentity: jest.fn(),
        linkByEmail: jest.fn(),
      }),
    ).rejects.toMatchObject({ code });
  });
});
