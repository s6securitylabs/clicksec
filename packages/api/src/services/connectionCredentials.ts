import { TextDecoder } from 'node:util';

import mongoose from 'mongoose';
import { z } from 'zod';

import { getPipelineCryptoRuntime } from '@/pipelines/secrets';
import { toTeamId } from '@/storage/core';
import {
  createSecret,
  getSecretWithCiphertext,
} from '@/storage/pipelineSecrets';

export const CONNECTION_CREDENTIAL_SELECT =
  '+password +passwordSecret +credentialRevision';

export class ConnectionCredentialError extends Error {
  constructor(
    readonly code:
      | 'ConnectionCredentialUnavailable'
      | 'ConnectionCredentialConflict' = 'ConnectionCredentialUnavailable',
  ) {
    super(code);
    this.name = 'ConnectionCredentialError';
  }
}

const objectId = z.preprocess(
  value =>
    value instanceof mongoose.Types.ObjectId ? value.toHexString() : value,
  z.string().regex(/^[a-f0-9]{24}$/),
);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const ownerSchema = z
  .object({
    kind: z.literal('connection-password'),
    connectionId: objectId,
    credentialRevision: revision,
  })
  .strict();
const MAX_PASSWORD_BYTES = 64 * 1024;
const MAX_CIPHERTEXT_BYTES = 512 * 1024;

const unavailable = (): never => {
  throw new ConnectionCredentialError();
};

/** Passwords that are being decrypted now, by what is stored of them. Nothing
 * stays here once that is done, neither a password nor an error. */
const opening = new Map<string, Promise<string>>();

/** Each decryption starts a program, and only a few may run at once. A dashboard
 * asks for the same password many times at once, so those calls share one. */
const openOnce = (
  key: string,
  open: () => Promise<string>,
): Promise<string> => {
  let password = opening.get(key);
  if (!password) {
    password = open().finally(() => opening.delete(key));
    opening.set(key, password);
  }
  return password;
};

export const resolveConnectionPassword = async (
  team: string,
  /** A stored connection, or the Mongoose document of one. */
  connection: {
    _id: unknown;
    team: unknown;
    password?: string;
    passwordSecret?: unknown;
    credentialRevision?: unknown;
  },
): Promise<string> => {
  try {
    const teamId = objectId.parse(team);
    const connectionId = objectId.parse(connection._id);
    if (objectId.parse(connection.team) !== teamId) unavailable();
    const errors: unknown = Reflect.get(connection, '$errors');
    if (
      errors !== null &&
      typeof errors === 'object' &&
      ['password', 'passwordSecret', 'credentialRevision'].some(field =>
        Reflect.has(errors, field),
      )
    )
      unavailable();
    if (connection.passwordSecret === undefined) {
      if (
        connection.credentialRevision !== undefined &&
        connection.credentialRevision !== 0
      )
        unavailable();
      if (connection.password === undefined) return '';
      return typeof connection.password === 'string'
        ? connection.password
        : unavailable();
    }
    const secretId = objectId.parse(connection.passwordSecret);
    const logicalRevision = revision.parse(connection.credentialRevision);
    const secret = await getSecretWithCiphertext(toTeamId(teamId), secretId);
    if (secret === null) {
      throw new ConnectionCredentialError();
    }
    if (secret.id !== secretId || secret.team !== teamId) unavailable();
    const owner = ownerSchema.parse(secret.owner);
    if (
      owner.connectionId !== connectionId ||
      owner.credentialRevision !== logicalRevision ||
      !Number.isSafeInteger(secret.version) ||
      secret.version < 1 ||
      !Buffer.isBuffer(secret.ciphertext) ||
      secret.ciphertext.byteLength < 1 ||
      secret.ciphertext.byteLength > MAX_CIPHERTEXT_BYTES
    )
      unavailable();
    const { age, keys } = getPipelineCryptoRuntime();
    const key = await keys.getKey(z.string().uuid().parse(secret.keyId));
    if (
      key.kind !== 'recipient' ||
      !['active', 'pending', 'retired'].includes(key.state) ||
      key.revokedAt !== undefined
    )
      unavailable();
    return await openOnce(
      `${secret.id} ${secret.keyId} ${secret.ciphertext.toString('base64')}`,
      async () => {
        const ciphertext = Buffer.from(secret.ciphertext);
        let plaintext: Buffer | undefined;
        try {
          plaintext = await age.decrypt(ciphertext, key.privatePath);
          if (plaintext.byteLength > MAX_PASSWORD_BYTES) unavailable();
          return new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
        } finally {
          plaintext?.fill(0);
          ciphertext.fill(0);
        }
      },
    );
  } catch (error) {
    if (error instanceof ConnectionCredentialError) throw error;
    throw new ConnectionCredentialError();
  }
};

/** Acknowledgment precedes the separate atomic Connection pointer switch.
 * Any failed/unknown switch deliberately retains this encrypted row. */
export const prepareConnectionPassword = async (
  team: string,
  connectionId: mongoose.Types.ObjectId,
  logicalRevision: number,
  password: string,
): Promise<mongoose.Types.ObjectId> => {
  let plaintext: Buffer | undefined;
  let ciphertext: Buffer | undefined;
  try {
    const teamId = toTeamId(objectId.parse(team));
    const ownerId = new mongoose.Types.ObjectId(objectId.parse(connectionId));
    revision.parse(logicalRevision);
    if (
      typeof password !== 'string' ||
      Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES ||
      password.length === 0
    )
      unavailable();
    const { age, keys } = getPipelineCryptoRuntime();
    const key = await keys.getActiveRecipient();
    if (
      key.kind !== 'recipient' ||
      key.state !== 'active' ||
      key.revokedAt !== undefined
    )
      unavailable();
    plaintext = Buffer.from(password, 'utf8');
    ciphertext = await age.encrypt(plaintext, key.publicPath);
    if (
      ciphertext.byteLength < 1 ||
      ciphertext.byteLength > MAX_CIPHERTEXT_BYTES
    )
      unavailable();
    const id = new mongoose.Types.ObjectId();
    const created = await createSecret(teamId, {
      id,
      name: `connection-password-${ownerId.toHexString()}-${id.toHexString()}`,
      owner: {
        kind: 'connection-password',
        connectionId: ownerId,
        credentialRevision: logicalRevision,
      },
      ciphertext,
      keyId: key.id,
    });
    if (created.id !== id.toHexString()) unavailable();
    return id;
  } catch (error) {
    if (error instanceof ConnectionCredentialError) throw error;
    throw new ConnectionCredentialError();
  } finally {
    plaintext?.fill(0);
    ciphertext?.fill(0);
  }
};
