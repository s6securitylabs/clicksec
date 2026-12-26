import { Api404Error } from '@/utils/errors';
import { setBusinessContext } from '@/utils/instrumentation';

export class LakeArchiveNotFoundError extends Api404Error {
  constructor() {
    super('Archive not found');
  }
}

export type LakeCredentialRole = 'reader' | 'continuous-writer' | 'maintenance';
export type LakeCredentialAction =
  | 'read'
  | 'create'
  | 'alter'
  | 'commit'
  | 'delete';

const allowedActions = (
  role: LakeCredentialRole,
): ReadonlySet<LakeCredentialAction> => {
  switch (role) {
    case 'reader':
      return new Set(['read']);
    case 'continuous-writer':
      return new Set(['read', 'create', 'alter', 'commit']);
    case 'maintenance':
      return new Set(['read', 'alter', 'commit', 'delete']);
  }
};

export function enforceLakeCredentialAction(
  role: LakeCredentialRole,
  action: LakeCredentialAction,
): true {
  if (!allowedActions(role).has(action)) {
    throw new Error(
      role === 'reader'
        ? 'lake credential is read-only'
        : 'lake credential action is not admitted',
    );
  }
  return true;
}

export async function authorizeLakeRead<T>(
  identity: Readonly<{
    authenticatedTeamId: string;
    requestedTeamId: string;
    userId: string;
  }>,
  lookup: () => Promise<T>,
): Promise<T> {
  setBusinessContext({
    teamId: identity.authenticatedTeamId,
    userId: identity.userId,
  });
  if (
    identity.authenticatedTeamId.length === 0 ||
    identity.requestedTeamId !== identity.authenticatedTeamId
  ) {
    throw new LakeArchiveNotFoundError();
  }
  return lookup();
}
