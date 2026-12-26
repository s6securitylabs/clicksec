import mongoose from 'mongoose';

import { coreProfile } from '@/services/singleNodeHotContract';
import { BaseError, StatusCode } from '@/utils/errors';

function refuseCoreConnectionWrite() {
  if (coreProfile())
    throw new BaseError(
      'Owned connection',
      StatusCode.FORBIDDEN,
      true,
      'Supported storage connections are provisioned and recovered by the installation',
    );
}

import type { ObjectId } from '@/models';
import { withPipelineSecretMutation } from '@/pipelines/secrets';
import {
  ConnectionCredentialError,
  prepareConnectionPassword,
  resolveConnectionPassword,
} from '@/services/connectionCredentials';
import type { Connection, ConnectionValues } from '@/storage/connections';
import * as storage from '@/storage/connections';
import { listAllConnections } from '@/storage/connections/allTeams';
import { RevisionConflictError, teamIdOf, toTeamId } from '@/storage/core';
import { objectIdSchema } from '@/utils/zod';

export type ConnectionValidation =
  | { ok: true }
  | { ok: false; status: 400 | 403; message: string };

export async function validateConnectionId(
  connection: unknown,
  teamId: string | ObjectId | undefined,
): Promise<ConnectionValidation> {
  const parsed = objectIdSchema.safeParse(connection);
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      message: 'connection must be a valid connection id',
    };
  }
  if (teamId == null) {
    return { ok: false, status: 403, message: 'Forbidden' };
  }
  if (!(await storage.connectionExists(teamIdOf(teamId), parsed.data))) {
    return {
      ok: false,
      status: 400,
      message: 'connection must be an existing connection id',
    };
  }
  return { ok: true };
}

// Returns all connections across all teams. Only intended for instance-level
// operations (e.g. startup auto-provisioning); user-facing routes must use
// the team-scoped variants below.
export const getConnections = listAllConnections;

export const getConnectionsByTeam = (team: string) =>
  storage.listConnections(teamIdOf(team));

/** The password is empty unless it was asked for. */
export async function getConnectionById(
  team: string,
  connectionId: string,
  selectPassword = false,
): Promise<(Connection & { password: string }) | null> {
  try {
    const teamId = teamIdOf(team);
    if (!selectPassword) {
      const connection = await storage.getConnection(teamId, connectionId);
      return connection && { ...connection, password: '' };
    }
    const found = await storage.getConnectionWithCredential(
      teamId,
      connectionId,
    );
    if (found === null) return null;
    const { connection, credential } = found;
    if (credential.malformed) throw new ConnectionCredentialError();
    return {
      ...connection,
      password: await resolveConnectionPassword(team, {
        ...connection,
        ...credential,
      }),
    };
  } catch (error) {
    if (error instanceof ConnectionCredentialError) throw error;
    throw new ConnectionCredentialError();
  }
}

type ConnectionWrite = ConnectionValues & { password?: string };

const publicWriteFields = (connection: ConnectionWrite): ConnectionValues => ({
  name: connection.name,
  host: connection.host,
  username: connection.username,
  ...(connection.hyperdxSettingPrefix === undefined
    ? {}
    : { hyperdxSettingPrefix: connection.hyperdxSettingPrefix }),
  ...(connection.isPrometheusEndpoint === undefined
    ? {}
    : { isPrometheusEndpoint: connection.isPrometheusEndpoint }),
  ...(connection.platformProvisioned === undefined
    ? {}
    : { platformProvisioned: connection.platformProvisioned }),
});

export async function createConnection(
  team: string,
  connection: ConnectionWrite,
) {
  refuseCoreConnectionWrite();
  return withPipelineSecretMutation(async () => {
    try {
      const _id = new mongoose.Types.ObjectId();
      const teamId = toTeamId(objectIdSchema.parse(team));
      const password = connection.password ?? '';
      if (typeof password !== 'string') throw new ConnectionCredentialError();
      return await storage.createConnection(
        teamId,
        _id,
        publicWriteFields(connection),
        password === ''
          ? undefined
          : {
              passwordSecret: await prepareConnectionPassword(
                team,
                _id,
                1,
                password,
              ),
              credentialRevision: 1,
            },
      );
    } catch (error) {
      if (error instanceof ConnectionCredentialError) throw error;
      throw new ConnectionCredentialError();
    }
  });
}

export async function updateConnection(
  team: string,
  connectionId: string,
  connection: ConnectionWrite,
  unsetFields: string[] = [],
) {
  refuseCoreConnectionWrite();
  return withPipelineSecretMutation(async () => {
    try {
      const teamId = toTeamId(objectIdSchema.parse(team));
      objectIdSchema.parse(connectionId);
      const read = await storage.getConnectionWithCredential(
        teamId,
        connectionId,
      );
      if (read === null) return null;
      const { connection: current, credential } = read;
      const logicalRevision =
        credential.credentialRevision === undefined
          ? 0
          : credential.credentialRevision;
      if (
        typeof logicalRevision !== 'number' ||
        !Number.isSafeInteger(logicalRevision) ||
        logicalRevision < 0 ||
        logicalRevision >= Number.MAX_SAFE_INTEGER ||
        (current.__v !== undefined &&
          (!Number.isSafeInteger(current.__v) ||
            current.__v < 0 ||
            current.__v >= Number.MAX_SAFE_INTEGER))
      )
        throw new ConnectionCredentialError();
      if (credential.passwordSecret !== undefined) {
        const reference =
          credential.passwordSecret instanceof mongoose.Types.ObjectId
            ? credential.passwordSecret.toHexString()
            : credential.passwordSecret;
        if (
          typeof reference !== 'string' ||
          !objectIdSchema.safeParse(reference).success ||
          logicalRevision === 0
        )
          throw new ConnectionCredentialError();
      }
      const remove = (
        ['hyperdxSettingPrefix', 'isPrometheusEndpoint'] as const
      ).filter(field => unsetFields.includes(field));
      if (
        connection.password !== undefined &&
        typeof connection.password !== 'string'
      )
        throw new ConnectionCredentialError();
      const reference = connection.password
        ? {
            passwordSecret: await prepareConnectionPassword(
              team,
              current._id,
              logicalRevision + 1,
              connection.password,
            ),
            credentialRevision: logicalRevision + 1,
          }
        : undefined;
      return await storage.updateConnection(
        teamId,
        read,
        publicWriteFields(connection),
        { remove, reference },
      );
    } catch (error) {
      if (error instanceof ConnectionCredentialError) throw error;
      if (error instanceof RevisionConflictError)
        throw new ConnectionCredentialError('ConnectionCredentialConflict');
      throw new ConnectionCredentialError();
    }
  });
}

export function deleteConnection(team: string, connectionId: string) {
  refuseCoreConnectionWrite();
  return storage.deleteConnection(teamIdOf(team), connectionId);
}
