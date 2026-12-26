import http from 'node:http';

import * as config from '@/config';
import { getOpampAgent, getServer } from '@/fixtures';
import { AgentToServer, ServerToAgent } from '@/opamp/utils/protobuf';

const ACCEPTS_REMOTE_CONFIG = 0x00000002;

const parseBinaryResponse = (
  response: NodeJS.ReadableStream,
  callback: (error: Error | null, body?: Buffer) => void,
) => {
  const chunks: Buffer[] = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
};

const encodeHeartbeat = (instanceUid: Buffer) =>
  Buffer.from(
    AgentToServer.encode(
      AgentToServer.create({
        instanceUid,
        sequenceNum: 1,
        capabilities: ACCEPTS_REMOTE_CONFIG,
        agentDescription: {
          nonIdentifyingAttributes: [
            {
              key: 'clicksec.agent.role',
              value: { stringValue: 'gateway' },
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
  status: number,
) =>
  getOpampAgent(server)
    .post('/v1/opamp')
    .set('Content-Type', 'application/x-protobuf')
    .set('Authorization', credential)
    .buffer(true)
    .parse(parseBinaryResponse)
    .send(encodeHeartbeat(instanceUid))
    .expect(status);

export const remoteConfig = (encoded: Buffer) => {
  const decoded = ServerToAgent.toObject(ServerToAgent.decode(encoded));
  return JSON.parse(
    Buffer.from(
      decoded.remoteConfig.config.configMap['config.json'].body,
    ).toString(),
  );
};

export const rawQuery = (
  username: string,
  password: string,
  sql: string,
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const target = new URL(config.CLICKHOUSE_HOST);
    const request = http.request(
      target,
      {
        method: 'POST',
        headers: {
          'X-ClickHouse-User': username,
          'X-ClickHouse-Key': password,
        },
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(sql);
  });
