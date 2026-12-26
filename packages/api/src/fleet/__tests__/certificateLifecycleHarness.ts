import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { request } from 'node:https';

import express from 'express';
import mongoose from 'mongoose';

import { issueEnrollmentToken } from '@/controllers/team';
import { createCertificateFixture } from '@/fleet/__tests__/certificateFixture';
import { createPrivateOpampServer } from '@/fleet/connectionServer';
import { AgentModel } from '@/models/agent';
import { AgentConnectionModel } from '@/models/agentConnection';
import EnrollmentToken from '@/models/enrollmentToken';
import { FleetConfigModel } from '@/models/fleetConfig';
import PrivilegedAudit from '@/models/privilegedAudit';
import Team from '@/models/team';
import { OpampController } from '@/opamp/controllers/opampController';
import { findByInstanceUidForTeam } from '@/opamp/services/agentStore';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

export async function createCertificateLifecycleHarness(uri: string) {
  let server: Server;
  let endpoint: string;
  const operations = new Set<Promise<void>>();
  let responseTransform:
    | ((requestBody: Buffer, responseBody: Buffer) => Promise<Buffer>)
    | undefined;
  const teams: string[] = [];
  const identities: Array<{
    teamId: string;
    instanceUid: string;
    enrollmentId: string;
    role: 'edge' | 'gateway';
    token: string;
    key: string;
  }> = [];
  const previousConfig = process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
  const start = async () => {
    const app = express();
    const controller = new OpampController();
    app.use(express.raw({ type: 'application/x-protobuf', limit: '64kb' }));
    app.post('/v1/opamp', (req, res) => {
      if (responseTransform) {
        const send = res.send.bind(res);
        res.send = body => {
          if (Buffer.isBuffer(body) && res.statusCode === 200) {
            void responseTransform!(req.body, body).then(send, () =>
              res.status(500).send('Owned response fixture failed'),
            );
          } else send(body);
          return res;
        };
      }
      const operation = controller.handleOpampMessage(req, res);
      operations.add(operation);
      void operation.finally(() => operations.delete(operation));
    });
    server = await createPrivateOpampServer(app);
    const listenPort = endpoint ? Number(new URL(endpoint).port) : 0;
    await new Promise<void>(done =>
      server.listen(listenPort, '127.0.0.1', done),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Native HTTPS fixture port missing');
    endpoint = `https://127.0.0.1:${address.port}/v1/opamp`;
    await certificates.files.write(
      certificates.path('policy.json'),
      JSON.stringify(certificates.policy(endpoint)),
    );
  };
  if (
    !uri ||
    !/^mongodb:\/\/127\.0\.0\.1:\d+\/clicksec_certificates_20261006(?:\?|$)/.test(
      uri,
    )
  )
    throw new Error('Owned isolated Mongo fixture required');
  await mongoose.connect(uri);
  const certificates = await createCertificateFixture();
  await certificates.files.write(
    certificates.path('policy.json'),
    JSON.stringify(certificates.policy('https://127.0.0.1/v1/opamp')),
  );
  process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE =
    certificates.path('policy.json');
  await Promise.all([
    AgentModel.init(),
    AgentConnectionModel.init(),
    PrivilegedAudit.init(),
  ]);
  await start();

  const stopServer = async () => {
    await new Promise<void>((done, reject) =>
      server.close(error => (error ? reject(error) : done())),
    );
    await Promise.all(operations);
  };
  const close = async () => {
    if (server) await stopServer();
    if (previousConfig == null)
      delete process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE;
    else process.env.CLICKSEC_OPAMP_CONNECTION_CONFIG_FILE = previousConfig;
    await Promise.all([
      AgentConnectionModel.deleteMany({ team: { $in: teams } }),
      AgentModel.deleteMany({ team: { $in: teams } }),
      EnrollmentToken.deleteMany({ team: { $in: teams } }),
      FleetConfigModel.deleteMany({ team: { $in: teams } }),
      PrivilegedAudit.deleteMany({ teamId: { $in: teams } }),
      Team.deleteMany({ _id: { $in: teams } }),
    ]);
    await mongoose.disconnect();
    if (certificates) await certificates.files.close();
  };
  const heartbeat = (instanceUid: string, role: string, csr?: Buffer) =>
    Buffer.from(
      AgentToServer.encode(
        AgentToServer.create({
          instanceUid: Buffer.from(instanceUid, 'hex'),
          sequenceNum: 1,
          capabilities: 0x102,
          agentDescription: {
            nonIdentifyingAttributes: [
              { key: 'clicksec.agent.role', value: { stringValue: role } },
              {
                key: 'clicksec.supervisor.connection.version',
                value: { stringValue: '1' },
              },
              {
                key: 'clicksec.supervisor.certificates',
                value: { stringValue: 'enabled' },
              },
            ],
          },
          ...(csr
            ? {
                connectionSettingsRequest: {
                  opamp: { certificateRequest: { csr } },
                },
              }
            : {}),
        }),
      ).finish(),
    );
  const post = async (input: {
    uid: string;
    role: string;
    token?: string;
    csr?: Buffer;
    certificate?: string;
    key?: string;
    ca?: string;
    forgedFingerprint?: string;
  }) => {
    const ca =
      input.ca ??
      (await certificates.files.read(certificates.path('server-ca.crt')));
    return new Promise<{ status: number; body: Buffer }>((done, reject) => {
      const req = request(
        endpoint,
        {
          method: 'POST',
          ca,
          cert: input.certificate,
          key: input.key,
          headers: {
            'Content-Type': 'application/x-protobuf',
            ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
            ...(input.forgedFingerprint
              ? { 'X-Client-Cert-Fingerprint': input.forgedFingerprint }
              : {}),
          },
        },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('end', () =>
            done({
              status: response.statusCode ?? 0,
              body: Buffer.concat(chunks),
            }),
          );
          response.on('error', reject);
        },
      );
      req.on('error', reject);
      req.setTimeout(5000, () =>
        req.destroy(new Error('TLS fixture request deadline')),
      );
      req.end(heartbeat(input.uid, input.role, input.csr));
    });
  };
  const register = async (role: 'edge' | 'gateway') => {
    const team = await Team.create({ name: `Owned ${role} certificate proof` });
    teams.push(team.id);
    const uid = randomBytes(16).toString('hex');
    const { rawToken } = await issueEnrollmentToken({
      teamId: team._id,
      instanceUid: uid,
      role,
      expiresInMinutes: 60,
      createdBy: new mongoose.Types.ObjectId(),
    });
    return { team, uid, rawToken };
  };
  const enroll = async (role: 'edge' | 'gateway', leaf: string) => {
    const { team, uid, rawToken } = await register(role);
    const client = await certificates.client(leaf);
    const response = await post({
      uid,
      role,
      token: rawToken,
      csr: client.csr,
    });
    expect(response.status).toBe(200);
    const hydrated = await findByInstanceUidForTeam(uid, team.id);
    expect(
      hydrated?.agentDescription?.nonIdentifyingAttributes.find(
        attribute => attribute.key === 'clicksec.supervisor.connection.version',
      )?.value,
    ).toEqual({ stringValue: '1' });
    const message = ServerToAgent.toObject(
      ServerToAgent.decode(response.body),
      { bytes: Buffer, longs: Number },
    );
    expect(
      message.connectionSettings.opamp.certificate.privateKey?.length ?? 0,
    ).toBe(0);
    expect(message.connectionSettings.opamp.tls.caPemContents).toBe(
      await certificates.files.read(certificates.path('server-ca.crt')),
    );
    expect(
      Buffer.from(
        message.connectionSettings.opamp.certificate.caCert,
      ).toString(),
    ).toBe(await certificates.files.read(certificates.path('client-ca.crt')));
    const agent = await AgentModel.findOne({
      team: team.id,
      instanceUid: uid,
    }).orFail();
    const identity = {
      teamId: team.id,
      instanceUid: uid,
      enrollmentId: agent.id,
      role,
      token: team.apiKey,
      key: client.key,
    };
    identities.push(identity);
    const pending = await AgentConnectionModel.findOne({
      team: team.id,
      instanceUid: uid,
    }).orFail();
    expect(pending.pending?.certificate).toBeTruthy();
    expect(pending.active).toBeUndefined();
    expect(
      await PrivilegedAudit.findOne({
        teamId: team.id,
        correlationId: pending.pending?.correlationId,
      }).lean(),
    ).toMatchObject({ outcome: 'pending' });
    return { identity, client, receipt: pending.pending! };
  };
  const restart = async () => {
    await stopServer();
    await mongoose.disconnect();
    await mongoose.connect(uri);
    await start();
  };
  return {
    certificates,
    teams,
    identities,
    post,
    enroll,
    register,
    endpoint: () => endpoint,
    transformResponses: (transform: typeof responseTransform) => {
      responseTransform = transform;
    },
    restart,
    close,
  };
}
