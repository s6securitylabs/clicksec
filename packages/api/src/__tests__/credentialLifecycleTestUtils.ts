import { z } from 'zod';

import { getAgent, getOpampAgent, getServer } from '@/fixtures';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

export const ACCEPTS_REMOTE_CONFIG = 0x00000002;
export const ACCEPTS_OPAMP_CONNECTION_SETTINGS = 0x00000100;

const enrollmentTokenResponseSchema = z.object({
  id: z.string(),
  prefix: z.string(),
  token: z.string(),
});

const parseBinaryResponse = (
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
};

export const uid = (suffix: string) =>
  Buffer.from(suffix.padStart(32, '0').slice(-32), 'hex');

export const heartbeat = (
  instanceUid: Buffer,
  role: 'edge' | 'gateway' = 'edge',
  capabilities = ACCEPTS_REMOTE_CONFIG,
) =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid,
        sequenceNum: 1,
        capabilities,
        agentDescription: {
          nonIdentifyingAttributes: [
            {
              key: 'clicksec.agent.role',
              value: { stringValue: role },
            },
          ],
        },
      }),
    ).finish(),
  );

export const postHeartbeat = (
  server: ReturnType<typeof getServer>,
  instanceUid: Buffer,
  credential: string,
  expectedStatus: number,
  role: 'edge' | 'gateway' = 'edge',
  capabilities = ACCEPTS_REMOTE_CONFIG,
) =>
  getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf')
    .set('Authorization', credential)
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(heartbeat(instanceUid, role, capabilities))
    .expect(expectedStatus);

export const receiverTokens = (encoded: Buffer): string[] => {
  const decoded = ServerToAgent.toObject(ServerToAgent.decode(encoded));
  const body = Buffer.from(
    decoded.remoteConfig.config.configMap['config.json'].body,
  ).toString();
  return JSON.parse(body).extensions['bearertokenauth/hyperdx'].tokens;
};

export const issueEnrollmentToken = async (
  agent: ReturnType<typeof getAgent>,
  instanceUid: Buffer,
  role?: 'edge' | 'gateway',
) => {
  const response = await agent
    .post('/team/enrollment-tokens')
    .send({
      instanceUid: instanceUid.toString('hex'),
      ...(role ? { role } : {}),
      expiresInMinutes: 60,
    })
    .expect(201);
  return enrollmentTokenResponseSchema.parse(response.body);
};
