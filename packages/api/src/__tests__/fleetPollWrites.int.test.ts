import mongoose from 'mongoose';

import {
  issueEnrollmentToken,
  postHeartbeat,
  uid,
} from '@/__tests__/credentialLifecycleTestUtils';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { FleetConfigModel } from '@/models/fleetConfig';
import { VersionHistoryModel } from '@/models/versionHistory';
import { postCapabilityHeartbeat } from '@/opamp/__tests__/capabilityInventoryTestUtils';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

// Accepts remote configuration and reports its health and what it applied.
const CAPABILITIES = 0x1803;
const POLLS = 5;

const decodeOffer = (body: Buffer) => {
  const { remoteConfig } = ServerToAgent.toObject(ServerToAgent.decode(body));
  return {
    hash: Buffer.from(remoteConfig.configHash).toString('hex'),
    config: Buffer.from(
      remoteConfig.config.configMap['config.json'].body,
    ).toString(),
  };
};

type Write = { operation: string; collection?: string; fields?: string[] };

/** Every write MongoDB records while the action runs, whoever makes it. */
const recordWrites = async (action: () => Promise<void>) => {
  const { db } = mongoose.connection;
  if (db == null) throw new Error('MongoDB is not connected');
  const stream = db.watch();
  const writes: Write[] = [];
  try {
    // The first call opens the stream on the server.
    await stream.tryNext();
    await action();
    // Changes arrive in order, so everything before the marker has been seen.
    await db.collection('poll_write_markers').insertOne({});
    for (;;) {
      const change = await stream.next();
      const collection =
        'ns' in change && 'coll' in change.ns ? change.ns.coll : undefined;
      if (collection === 'poll_write_markers') {
        if (change.operationType === 'insert') return writes;
        continue;
      }
      writes.push({
        operation: change.operationType,
        collection,
        ...(change.operationType === 'update'
          ? {
              // MongoDB may name a changed record or only the field inside it.
              fields: Object.keys(change.updateDescription.updatedFields ?? {})
                .map(field => field.split('.')[0])
                .sort(),
            }
          : {}),
      });
    }
  } finally {
    await stream.close();
  }
};

describe('MongoDB writes made by a polling fleet collector', () => {
  const server = getServer();
  beforeAll(async () => {
    await server.start();
    await Promise.all([
      AgentModel.init(),
      FleetConfigModel.init(),
      VersionHistoryModel.init(),
    ]);
  });
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  it('records only that the collector was seen until its configuration changes', async () => {
    const { agent: session, team } = await getLoggedInAgent(server);
    const instanceUid = uid('1311');
    const token = await issueEnrollmentToken(session, instanceUid, 'edge');
    const enrolled = decodeOffer(
      (
        await postHeartbeat(
          server,
          instanceUid,
          token.token,
          200,
          'edge',
          CAPABILITIES,
        )
      ).body,
    );
    let sequenceNum = 2;
    const poll = async (appliedHash: string) => {
      const { body } = await postCapabilityHeartbeat(
        server,
        team.apiKey,
        Buffer.from(
          AgentToServer.encode(
            AgentToServer.create({
              instanceUid,
              sequenceNum: sequenceNum++,
              capabilities: CAPABILITIES,
              health: { healthy: true },
              remoteConfigStatus: {
                status: 1,
                lastRemoteConfigHash: Buffer.from(appliedHash, 'hex'),
              },
            }),
          ).finish(),
        ),
      );
      return decodeOffer(body);
    };
    // The first report after enrolment tells the server what was applied.
    await poll(enrolled.hash);

    const fleetBefore = await FleetConfigModel.find({}).lean();
    const historyBefore = await VersionHistoryModel.find({}).lean();
    expect(fleetBefore).toHaveLength(1);

    const writes = await recordWrites(async () => {
      for (let i = 0; i < POLLS; i++) {
        expect((await poll(enrolled.hash)).hash).toBe(enrolled.hash);
      }
    });

    // Fleet health needs the time of each heartbeat. Nothing else is written.
    expect(writes).toEqual(
      Array.from({ length: POLLS }, () => ({
        operation: 'update',
        collection: AgentModel.collection.name,
        fields: ['health', 'lastSeen', 'sequenceNum', 'updatedAt'],
      })),
    );
    expect(await FleetConfigModel.find({}).lean()).toEqual(fleetBefore);
    expect(await VersionHistoryModel.find({}).lean()).toEqual(historyBefore);

    await session
      .put('/fleet-config')
      .send({
        expectedVersion: 1,
        content: { service: { telemetry: { logs: { level: 'debug' } } } },
        reason: 'A real change',
      })
      .expect(200);
    await session
      .post('/fleet-config/rollouts')
      .send({
        selector: { role: 'edge' },
        toVersion: 2,
        expectedVersion: 2,
        reason: 'Send the change to the collector',
      })
      .expect(201);

    const changed = await poll(enrolled.hash);
    expect(changed.hash).not.toBe(enrolled.hash);
    expect(JSON.parse(changed.config).service.telemetry.logs.level).toBe(
      'debug',
    );
  });
});
