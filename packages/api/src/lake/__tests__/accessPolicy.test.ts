import {
  authorizeLakeRead,
  enforceLakeCredentialAction,
} from '@/lake/accessPolicy';

describe('lake authorization and credential roles', () => {
  it('authorizes before capability lookup', async () => {
    const lookup = jest.fn(async () => ({ available: true as const }));
    await expect(
      authorizeLakeRead(
        {
          authenticatedTeamId: 'team-a',
          requestedTeamId: 'team-b',
          userId: 'user-a',
        },
        lookup,
      ),
    ).rejects.toMatchObject({
      statusCode: 404,
      name: 'Archive not found',
      message: 'Not Found',
    });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('returns bounded own-team capabilities without credentials or storage paths', async () => {
    const result = await authorizeLakeRead(
      {
        authenticatedTeamId: 'team-a',
        requestedTeamId: 'team-a',
        userId: 'user-a',
      },
      async () => ({
        available: true,
        freshness: 'fresh',
        latestSnapshot: '42',
      }),
    );
    expect(result).toEqual({
      available: true,
      freshness: 'fresh',
      latestSnapshot: '42',
    });
    expect(JSON.stringify(result)).not.toMatch(
      /credential|secret|prefix|bucket/,
    );
  });

  it.each(['create', 'alter', 'commit', 'delete'] as const)(
    'denies %s to a read-only role',
    action => {
      expect(() => enforceLakeCredentialAction('reader', action)).toThrow(
        'read-only',
      );
    },
  );

  it('allows reads only to the reader and bounds writer roles', () => {
    expect(enforceLakeCredentialAction('reader', 'read')).toBe(true);
    expect(enforceLakeCredentialAction('continuous-writer', 'commit')).toBe(
      true,
    );
    expect(() =>
      enforceLakeCredentialAction('continuous-writer', 'delete'),
    ).toThrow();
    expect(enforceLakeCredentialAction('maintenance', 'delete')).toBe(true);
  });
});
