import ConnectionModel, {
  type ConnectionDocument,
  type IConnection,
} from '@/models/connection';
import { toRecord } from '@/storage/records';

import type { Connection, ConnectionWithCredential } from './types';

export { ConnectionModel };

export const toConnection = (document: ConnectionDocument): Connection => {
  // A connection that was just stored still has these. They must not go further.
  const {
    password: _password,
    passwordSecret: _passwordSecret,
    credentialRevision: _credentialRevision,
    ...connection
  } = toRecord<IConnection>(document);
  return { ...connection, team: String(connection.team) };
};

const CREDENTIAL = [
  'password',
  'passwordSecret',
  'credentialRevision',
] as const;
export const SELECT_CREDENTIAL = CREDENTIAL.map(field => `+${field}`).join(' ');

export const toConnectionWithCredential = (
  document: ConnectionDocument,
): ConnectionWithCredential => {
  // Mongoose leaves out a value it cannot read, and notes it here.
  const errors: unknown = Reflect.get(document, '$errors');
  return {
    connection: toConnection(document),
    credential: {
      password: document.password,
      passwordSecret: document.passwordSecret,
      credentialRevision: document.credentialRevision,
      malformed:
        errors !== null &&
        typeof errors === 'object' &&
        CREDENTIAL.some(field => Reflect.has(errors, field)),
    },
  };
};
