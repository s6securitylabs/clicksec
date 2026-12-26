import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as config from '@/config';
import { getLoggedInAgent, getServer } from '@/fixtures';
import { AgentModel } from '@/models/agent';
import { createEnrollmentCredential } from '@/opamp/__tests__/enrollmentTestUtils';
import {
  availablePort,
  eventually,
  listen,
  physicalCollectorConfig,
  physicalPipelineDefinition,
  receiptDropProxy,
  sendPhysicalLog,
  startPhysicalCollector,
} from '@/opamp/__tests__/pipelineDeliveryPhysicalFixture';
import { writeConfinedFile } from '@/pipelines/testSupport/managedOtlpIngressFixture';

const binary = process.env.CLICKSEC_PHYSICAL_COLLECTOR_BINARY;
const physicalIt = binary ? it : it.skip;
if (binary) jest.retryTimes(0);

const stop = async (child: ChildProcess | undefined) => {
  if (child == null || child.exitCode != null || child.signalCode != null)
    return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 5_000)),
  ]);
  if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
};

describe('physical Collector delivery repair exchange', () => {
  const server = getServer();
  beforeAll(async () => server.start());
  afterEach(async () => server.clearDBs());
  afterAll(async () => server.stop());

  physicalIt(
    'recovers a lost receipt and refuses a terminal repeat after restart',
    async () => {
      const { agent, team } = await getLoggedInAgent(server);
      const pipeline = await agent
        .post('/pipelines')
        .send(physicalPipelineDefinition)
        .expect(201);
      const gatewayId = 'physical-gateway';
      const incarnation = 'physical-incarnation';
      const instanceUid = randomUUID();
      const enrollment = await createEnrollmentCredential(
        team._id,
        Buffer.from(instanceUid.replaceAll('-', ''), 'hex'),
        'gateway',
      );
      const state = await mkdtemp(join(tmpdir(), 'clicksec-physical-repair-'));
      const receiverPort = await availablePort();
      let sinkStatus = 400;
      let sinkAttempts = 0;
      let sinkRequests = 0;
      const sinkSamples: string[] = [];
      const sink = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
          const bytes = Buffer.concat(chunks);
          sinkRequests += 1;
          sinkSamples.push(bytes.toString().slice(0, 250));
          const ownEvent = bytes.includes(Buffer.from('physical repair probe'));
          if (ownEvent) sinkAttempts += 1;
          res.writeHead(ownEvent ? sinkStatus : 200, {
            'content-type': 'application/json',
          });
          res.end('{}');
        });
      });
      const sinkPort = await listen(sink);
      const proxy = receiptDropProxy(config.OPAMP_PORT);
      const proxyPort = await listen(proxy.server);
      const collectorConfig = physicalCollectorConfig({
        state,
        instanceUid,
        enrollment,
        opampPort: proxyPort,
        receiverPort,
        teamId: team._id.toString(),
        pipelineId: pipeline.body.id,
        gatewayId,
        incarnation,
        sinkPort,
      });
      const configPath = join(state, 'config.json');
      await writeConfinedFile(
        state,
        configPath,
        JSON.stringify(collectorConfig),
      );
      const output: string[] = [];
      let lastTerminalPage: unknown;
      let child: ChildProcess | undefined;
      try {
        child = startPhysicalCollector(binary!, configPath, output);
        await eventually(async () => {
          if (child?.exitCode != null)
            throw new Error(
              `Collector exited: ${output.join('').slice(-4000)}`,
            );
          return (
            (await AgentModel.findOne({
              team: team._id,
              instanceUid: instanceUid.replaceAll('-', ''),
              'labels.gateway-id': gatewayId,
              'labels.gateway-incarnation': incarnation,
            })) != null
          );
        }, 'actual Collector enrollment');
        await eventually(async () => {
          const response = await sendPhysicalLog(receiverPort).catch(
            () => undefined,
          );
          if (response == null) return false;
          if (
            response.status !== 200 ||
            response.body.includes('rejectedLogRecords')
          )
            throw new Error(
              `Collector admission ${response.status}: ${response.body}`,
            );
          return true;
        }, 'durable event admission');
        await eventually(
          async () => sinkAttempts > 0,
          'permanent sink failure',
          10_000,
        );
        const inventoryUrl = `/pipelines/${pipeline.body.id}/delivery-failures`;
        const inventory = await agent
          .post(inventoryUrl)
          .send({
            idempotencyKey: 'physical-inventory-0001',
            gatewayId,
            incarnation,
            afterSequence: 0,
            afterSink: '',
            limit: 25,
          })
          .expect(201);
        let entry: Record<string, unknown> | undefined;
        await eventually(async () => {
          const result = await agent.get(
            `${inventoryUrl}/${inventory.body.requestId}`,
          );
          if (result.body.status !== 'completed') return false;
          entry = result.body.entries[0];
          return entry != null;
        }, 'real failure inventory response');
        const repairUrl = `/pipelines/${pipeline.body.id}/delivery-repairs`;
        const exactRepair = {
          gatewayId,
          incarnation,
          sequence: entry!.sequence,
          eventId: entry!.eventId,
          sink: entry!.sink,
          expectedAttempts: entry!.attempts,
          reason: 'Sink recovered during local physical proof',
        };
        sinkStatus = 200;
        proxy.setDrop(true);
        const repair = await agent
          .post(repairUrl)
          .send({
            idempotencyKey: 'physical-redrive-0001',
            ...exactRepair,
          })
          .expect(201);
        await eventually(
          async () => proxy.dropped() > 0,
          'intercepted redrive receipt before API acknowledgement',
        );
        const pending = await agent.get(
          `${repairUrl}/${repair.body.commandId}`,
        );
        expect(pending.body.status).not.toBe('receipted');
        const receiptStopped = new Promise(resolve =>
          child!.once('exit', resolve),
        );
        if (!child.kill('SIGKILL'))
          throw new Error('Collector hard stop before receipt retry failed');
        await receiptStopped;
        expect(child.signalCode).toBe('SIGKILL');
        proxy.setDrop(false);
        child = startPhysicalCollector(binary!, configPath, output);
        await eventually(async () => {
          const result = await agent.get(
            `${repairUrl}/${repair.body.commandId}`,
          );
          return result.body.status === 'receipted';
        }, 'durable redrive receipt after lost ack and hard restart');
        await eventually(async () => sinkAttempts > 1, 'redriven delivery');
        const terminalPage = await agent
          .post(inventoryUrl)
          .send({
            idempotencyKey: 'physical-inventory-0002',
            gatewayId,
            incarnation,
            afterSequence: 0,
            afterSink: '',
            limit: 25,
          })
          .expect(201);
        await eventually(async () => {
          const result = await agent.get(
            `${inventoryUrl}/${terminalPage.body.requestId}`,
          );
          lastTerminalPage = result.body;
          return (
            result.body.status === 'completed' &&
            result.body.entries.length === 0
          );
        }, 'terminal inventory after delivery');
        const hardStopped = new Promise(resolve =>
          child!.once('exit', resolve),
        );
        if (!child.kill('SIGKILL'))
          throw new Error('Collector hard stop failed');
        await hardStopped;
        expect(child.signalCode).toBe('SIGKILL');
        child = startPhysicalCollector(binary!, configPath, output);
        const recoveredPage = await agent
          .post(inventoryUrl)
          .send({
            idempotencyKey: 'physical-inventory-0003',
            gatewayId,
            incarnation,
            afterSequence: 0,
            afterSink: '',
            limit: 25,
          })
          .expect(201);
        await eventually(async () => {
          const result = await agent.get(
            `${inventoryUrl}/${recoveredPage.body.requestId}`,
          );
          return (
            result.body.status === 'completed' &&
            result.body.entries.length === 0
          );
        }, 'inventory after hard Collector restart');
        const stale = await agent
          .post(repairUrl)
          .send({ ...exactRepair, idempotencyKey: 'physical-redrive-0002' })
          .expect(201);
        await eventually(async () => {
          const result = await agent.get(
            `${repairUrl}/${stale.body.commandId}`,
          );
          return result.body.status === 'rejected';
        }, 'physical terminal redrive refusal');
        const rejected = await agent.get(
          `${repairUrl}/${stale.body.commandId}`,
        );
        expect(rejected.body).toMatchObject({
          status: 'rejected',
          refusalCode: 'sequence_missing',
        });
        expect(sinkAttempts).toBe(2);
      } catch (error) {
        throw new Error(
          `${String(error)}; sink attempts=${sinkAttempts}; requests=${sinkRequests}; dropped receipts=${proxy.dropped()}; terminal=${JSON.stringify(lastTerminalPage)}; samples=${JSON.stringify(sinkSamples)}; Collector output=${output.join('').slice(-6000)}`,
        );
      } finally {
        await stop(child);
        await new Promise<void>(resolve => proxy.server.close(() => resolve()));
        await new Promise<void>(resolve => sink.close(() => resolve()));
        await rm(state, { recursive: true, force: true });
      }
    },
    180_000,
  );
});
