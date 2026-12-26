import type mongoose from 'mongoose';

import { RevisionConflictError, type TeamId } from '@/storage/core';
import { toId } from '@/storage/records';

import {
  ConnectionModel,
  SELECT_CREDENTIAL,
  toConnection,
  toConnectionWithCredential,
} from './records';
import type {
  Connection,
  ConnectionValues,
  ConnectionWithCredential,
  PasswordReference,
} from './types';

export async function listConnections(team: TeamId): Promise<Connection[]> {
  const found = await ConnectionModel.find({ team });
  return found.map(toConnection);
}

const find = (team: TeamId, id: string, fields = '') =>
  ConnectionModel.findOne({ _id: id, team }).select(fields).exec();

export async function getConnection(
  team: TeamId,
  id: string,
): Promise<Connection | null> {
  const found = await find(team, id);
  return found && toConnection(found);
}

/** Only for resolving, changing or checking the password. */
export async function getConnectionWithCredential(
  team: TeamId,
  id: string,
): Promise<ConnectionWithCredential | null> {
  const found = await find(team, id, SELECT_CREDENTIAL);
  return found && toConnectionWithCredential(found);
}

export const connectionExists = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  (await ConnectionModel.exists({ _id: id, team })) !== null;

/**
 * Store a connection under an id the caller made, because the secret that holds
 * its password names it. Without a reference it has no password.
 */
export async function createConnection(
  team: TeamId,
  id: mongoose.Types.ObjectId,
  values: ConnectionValues,
  reference?: PasswordReference,
): Promise<Connection> {
  const [created] = await ConnectionModel.create(
    [
      {
        ...values,
        ...(reference ?? { password: '', credentialRevision: 0 }),
        _id: id,
        team: toId(team),
      },
    ],
    { writeConcern: { w: 'majority' } },
  );
  return toConnection(created);
}

const asRead = (value: unknown) =>
  value === undefined ? { $exists: false } : value;

/**
 * Change these fields and remove the ones in `remove`. A new password reference
 * takes the place of the old one. Throws RevisionConflictError if the
 * connection or its password was changed or deleted since `read` was read.
 */
export async function updateConnection(
  team: TeamId,
  read: ConnectionWithCredential,
  values: ConnectionValues,
  {
    remove = [],
    reference,
  }: {
    remove?: ('hyperdxSettingPrefix' | 'isPrometheusEndpoint')[];
    reference?: PasswordReference;
  } = {},
): Promise<Connection> {
  const unset = Object.fromEntries(
    [...remove, ...(reference ? ['password'] : [])].map(field => [field, '']),
  );
  const updated = await ConnectionModel.findOneAndUpdate(
    {
      _id: read.connection.id,
      team,
      __v: asRead(read.connection.__v),
      credentialRevision: asRead(read.credential.credentialRevision),
      passwordSecret: asRead(read.credential.passwordSecret),
    },
    {
      $set: { ...values, ...reference },
      $inc: { __v: 1 },
      ...(Object.keys(unset).length > 0 && { $unset: unset }),
    },
    { new: true, runValidators: true, writeConcern: { w: 'majority' } },
  );
  if (!updated) throw new RevisionConflictError();
  return toConnection(updated);
}

/**
 * Store the connection that belongs to the installation, without a password,
 * unless it is there already, and return what is stored. Fails if another team
 * has this id.
 */
export async function addManagedConnection(
  team: TeamId,
  id: string,
  values: ConnectionValues,
): Promise<ConnectionWithCredential | null> {
  await ConnectionModel.updateOne(
    { _id: id, team },
    { $setOnInsert: { ...values, password: '', platformProvisioned: true } },
    { upsert: true },
  );
  return getConnectionWithCredential(team, id);
}

/** False when the team has no such connection. */
export const deleteConnection = async (
  team: TeamId,
  id: string,
): Promise<boolean> =>
  (await ConnectionModel.findOneAndDelete({ _id: id, team })) !== null;
