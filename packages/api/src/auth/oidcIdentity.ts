export type OidcClaims = {
  email?: unknown;
  email_verified?: unknown;
  iss?: unknown;
  name?: unknown;
  sub?: unknown;
};

export type OidcIdentityErrorCode =
  | 'email_mismatch'
  | 'email_not_verified'
  | 'missing_issuer'
  | 'missing_subject'
  | 'not_provisioned';

export class OidcIdentityError extends Error {
  constructor(public readonly code: OidcIdentityErrorCode) {
    super(code);
    this.name = 'OidcIdentityError';
  }
}

type IdentityDependencies<User> = {
  bootstrapEmail?: string;
  findByIdentity: (issuer: string, subject: string) => Promise<User | null>;
  linkByEmail: (input: {
    email: string;
    issuer: string;
    name?: string;
    subject: string;
  }) => Promise<User | null>;
};

export async function resolveOidcIdentity<User>(
  claims: OidcClaims,
  dependencies: IdentityDependencies<User>,
): Promise<User> {
  if (typeof claims.iss !== 'string' || claims.iss.length === 0) {
    throw new OidcIdentityError('missing_issuer');
  }
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new OidcIdentityError('missing_subject');
  }

  const existing = await dependencies.findByIdentity(claims.iss, claims.sub);
  if (existing != null) return existing;

  const bootstrapEmail = dependencies.bootstrapEmail?.toLowerCase();
  if (bootstrapEmail == null) {
    throw new OidcIdentityError('not_provisioned');
  }

  const claimedEmail =
    typeof claims.email === 'string' ? claims.email.toLowerCase() : undefined;
  if (claimedEmail !== bootstrapEmail) {
    throw new OidcIdentityError('email_mismatch');
  }
  if (claims.email_verified !== true) {
    throw new OidcIdentityError('email_not_verified');
  }

  const linked = await dependencies.linkByEmail({
    email: bootstrapEmail,
    issuer: claims.iss,
    ...(typeof claims.name === 'string' && claims.name.length > 0
      ? { name: claims.name }
      : {}),
    subject: claims.sub,
  });
  if (linked != null) return linked;

  // A second callback can win the atomic link update. Resolve the now-linked
  // immutable identity rather than treating the harmless race as a failure.
  const raced = await dependencies.findByIdentity(claims.iss, claims.sub);
  if (raced != null) return raced;
  throw new OidcIdentityError('not_provisioned');
}
