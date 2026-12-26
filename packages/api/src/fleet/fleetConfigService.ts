import mongoose from 'mongoose';

import {
  type FleetConfigContent,
  FleetConfigValidationError,
} from '@/fleet/fleetConfigSchema';
import { FleetConfigModel, type IFleetConfig } from '@/models/fleetConfig';
import {
  applyVersionedMutation,
  type VersionHistoryActor,
} from '@/models/versionHistory';
import { teamIdOf } from '@/storage/core';
import { listVersions } from '@/storage/versions';
import { BaseError, StatusCode } from '@/utils/errors';
import {
  getCounter,
  setBusinessContext,
  withSpan,
} from '@/utils/instrumentation';

type FleetConfigDocument = mongoose.HydratedDocument<IFleetConfig>;

const validateTeam = (team: string) => {
  if (!mongoose.Types.ObjectId.isValid(team)) {
    throw new FleetConfigValidationError(['team']);
  }
};

export class FleetTransactionsUnavailableError extends BaseError {
  constructor() {
    super(
      'FleetTransactionsUnavailable',
      StatusCode.SERVICE_UNAVAILABLE,
      true,
      'Fleet mutation routes require a writable MongoDB replica set with transaction support',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const transactionReadinessCounter = getCounter(
  'hyperdx.fleet.transaction_readiness',
  {
    description:
      'Count of fleet transaction readiness probes, labeled by bounded outcome.',
  },
);

let verifiedDatabase: typeof mongoose.connection.db | undefined;
let verificationInFlight: Promise<void> | undefined;

const probeFleetTransactions = async () => {
  const database = mongoose.connection.db;
  if (database == null) throw new FleetTransactionsUnavailableError();

  const hello = await database.admin().command({ hello: 1 });
  if (hello.setName == null || hello.isWritablePrimary !== true) {
    throw new FleetTransactionsUnavailableError();
  }

  const probeId = new mongoose.Types.ObjectId();
  const collection = database.collection('fleet_transaction_probes');
  const session = await mongoose.connection.startSession();
  try {
    session.startTransaction({
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
    await collection.insertOne({ _id: probeId, at: new Date() }, { session });
    await session.abortTransaction();
  } finally {
    if (session.inTransaction()) await session.abortTransaction();
    await session.endSession();
  }
  if ((await collection.countDocuments({ _id: probeId })) !== 0) {
    throw new FleetTransactionsUnavailableError();
  }
};

export const assertFleetTransactionsReady = async (): Promise<void> => {
  const database = mongoose.connection.db;
  if (database != null && verifiedDatabase === database) {
    try {
      const hello = await database.admin().command({ hello: 1 });
      if (hello.setName != null && hello.isWritablePrimary === true) return;
    } catch {
      // Fall through to the same static readiness failure used by the probe.
    }
    verifiedDatabase = undefined;
    throw new FleetTransactionsUnavailableError();
  }
  if (verificationInFlight != null) return verificationInFlight;

  verificationInFlight = withSpan('fleet.transaction_readiness', async span => {
    try {
      await probeFleetTransactions();
      verifiedDatabase = mongoose.connection.db;
      transactionReadinessCounter.add(1, { outcome: 'ready' });
      span.setAttribute('hyperdx.fleet.transaction_ready', true);
    } catch {
      transactionReadinessCounter.add(1, { outcome: 'unavailable' });
      span.setAttribute('hyperdx.fleet.transaction_ready', false);
      throw new FleetTransactionsUnavailableError();
    }
  }).finally(() => {
    verificationInFlight = undefined;
  });
  return verificationInFlight;
};

export const getOrCreateFleetConfig = async (
  team: string,
): Promise<FleetConfigDocument> => {
  validateTeam(team);
  setBusinessContext({ teamId: team });
  // OpAMP polls this path for every offer. Read current state each time without
  // taking a write lock or advancing updatedAt on an already initialized fleet.
  const existing = await FleetConfigModel.findOne({ team });
  if (existing != null) return existing;

  const now = new Date();
  const fleetConfig = await FleetConfigModel.findOneAndUpdate(
    { team },
    {
      $setOnInsert: {
        team,
        schemaVersion: 1,
        version: 1,
        content: {},
        lastKnownGoodVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      new: true,
      runValidators: true,
      setDefaultsOnInsert: true,
      upsert: true,
      // Another caller may initialize after our read. Only insertion should
      // change timestamps; the unique team index keeps initialization atomic.
      timestamps: false,
    },
  ).catch(async error => {
    if (
      error instanceof mongoose.mongo.MongoServerError &&
      error.code === 11000
    ) {
      // Concurrent initialization can lose the unique-team insert race. Only
      // the winning state for this team may satisfy that failed initialization.
      const initialized = await FleetConfigModel.findOne({ team });
      if (initialized != null) return initialized;
    }
    throw error;
  });
  if (fleetConfig == null) {
    throw new Error('Fleet config upsert returned no document');
  }
  return fleetConfig;
};

export const getFleetConfig = async (
  team: string,
): Promise<FleetConfigDocument | null> => {
  validateTeam(team);
  setBusinessContext({ teamId: team });
  return FleetConfigModel.findOne({ team });
};

export const getFleetConfigHistory = async (team: string, limit = 100) => {
  const fleetConfig = await getOrCreateFleetConfig(team);
  return listVersions(
    teamIdOf(team),
    { kind: 'fleet-config', id: fleetConfig._id.toString() },
    limit,
  );
};

type MutateFleetConfigInput = {
  team: string;
  expectedVersion: number;
  actor: VersionHistoryActor;
  mutate: (content: Readonly<FleetConfigContent>) => unknown;
  reason?: string;
};

export const mutateFleetConfig = async ({
  team,
  expectedVersion,
  actor,
  mutate,
  reason,
}: MutateFleetConfigInput): Promise<FleetConfigDocument> => {
  const current = await getOrCreateFleetConfig(team);
  return applyVersionedMutation({
    model: FleetConfigModel,
    filter: { _id: current._id, team },
    expectedVersion,
    actor,
    mutate,
    reason,
  });
};
